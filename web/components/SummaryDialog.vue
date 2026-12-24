<script setup lang="ts">
// "Catch me up": pick a stretch of the chat (by default what was unread),
// have the room's AI summarize it. The result shows only here; the member
// may then post it to the group.
import MessageText from "./MessageText.vue";
import { computed, onBeforeUnmount, ref } from "vue";
import { aiHost, isOfficialAnthropic, SUMMARY_MAX } from "../../src/client/ai.js";
import { timerText, type ChatMessage } from "../../src/client/veil.js";
import { aiSourceFor, dismissUnread, guard, postSummary, room, summarizable, summarize, toast, ui, unreadWhenOpened } from "../session.js";
import { Sparkles, Timer, TriangleAlert, X } from "@lucide/vue";
import { $t } from "../i18n/index.js";
import T from "../i18n/T.vue";

const props = defineProps<{ roomId: string; messages: ChatMessage[] }>();
const emit = defineEmits<{ close: []; settings: [] }>();

const client = computed(() => (void ui.tick, room(props.roomId)?.client));
const src = computed(
  () => (void ui.tick, void ui.ai.hasKey, void ui.ai.model, void ui.ai.provider, void ui.workersAi.available, aiSourceFor(props.roomId)),
);
const host = computed(() => aiHost(src.value.cfg));
const vendor = computed(() => (isOfficialAnthropic(src.value.cfg) ? "Anthropic" : src.value.cfg.provider === "workers" ? "Cloudflare" : host.value));

const all = computed(() => props.messages.filter(summarizable));
const unreadIds = unreadWhenOpened(props.roomId).filter(summarizable).slice(-SUMMARY_MAX).map((m) => m.id);
/** "unread", or how many of the latest messages. */
const range = ref<"unread" | number>(unreadIds.length ? "unread" : Math.min(50, all.value.length));
/** "The latest N" choices, without repeats when the chat is shorter than that. */
const counts = computed(() => [...new Set([20, 50, 100].map((n) => Math.min(n, all.value.length)))].filter((n) => n > 0));
const ids = computed(() => (range.value === "unread" ? unreadIds : all.value.slice(-range.value).map((m) => m.id)));
const where = ref<"me" | "group">("me");

const stage = ref<"pick" | "run" | "done">("pick");
const text = ref("");
const error = ref("");
const result = ref<{ text: string; model: string; ids: string[] } | null>(null);
const posted = ref(false);
let ctl: AbortController | undefined;
onBeforeUnmount(() => ctl?.abort());

async function run() {
  stage.value = "run";
  text.value = "";
  error.value = "";
  ctl = new AbortController();
  try {
    result.value = await summarize(props.roomId, ids.value, (t) => (text.value = t), ctl.signal);
    text.value = result.value.text;
    stage.value = "done";
    if (range.value === "unread") dismissUnread(props.roomId);
    if (where.value === "group") await post();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    stage.value = "done";
  }
}

async function post() {
  if (!result.value || posted.value) return;
  try {
    await postSummary(props.roomId, result.value);
    posted.value = true;
    emit("close");
  } catch (e) {
    error.value = $t("没有发到群里：{message}", { message: e instanceof Error ? e.message : String(e) });
  }
}
const postNow = guard(post);

const copy = guard(async () => {
  await navigator.clipboard.writeText(text.value);
  toast($t("已复制"));
});
</script>

<template>
  <div class="overlay" @click.self="stage === 'pick' && emit('close')">
    <section id="summaryDialog" class="dialog">
      <header class="row">
        <h3 class="grow"><Sparkles :size="18" />{{ $t('AI 摘要') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>

      <template v-if="src.source === 'none'">
        <p>{{ $t('本群没有共享的 AI Key，你自己也还没有设置。可以请群主在「成员」里设置共享 Key，或者先用你自己的 Key。') }}</p>
        <div class="row actions">
          <span class="grow"></span>
          <button type="button" @click="emit('close')">{{ $t('取消') }}</button>
          <button class="primary" @click="emit('settings')">{{ $t('去设置') }}</button>
        </div>
      </template>

      <template v-else-if="stage === 'pick'">
        <div id="summaryWarning" class="warn small">
          <template v-if="src.source === 'workers'">
            <TriangleAlert /><b>{{ $t('要总结的消息会离开加密范围。') }}</b><T msg="它们会以明文经过 {s1}，交给 {s2} 上的模型处理（服务器不保存、不记录内容）。"><template #s1><b>{{ $t('本站的 Veil 服务器') }}</b></template><template #s2><b>Cloudflare</b></template></T>
          </template>
          <template v-else>
            <TriangleAlert /><b>{{ $t('要总结的消息会离开加密范围。') }}</b><T msg="它们会以明文发给 {s1}（{host}），由对方按它的数据政策处理。请求从你的浏览器直接发出，用{x}的 API Key，不经过 Veil 服务器。" :p="{ host, x: src.source === 'team' ? $t('群主共享') : $t('你自己') }"><template #s1><b>{{ vendor }}</b></template></T>
          </template>
          {{ $t('只发消息的文字和发送者的名字，不发附件。') }}
        </div>
        <div class="small muted">{{ $t('模型：') }}<b>{{ src.cfg.model }}</b><template v-if="src.source !== 'team'"> · <a href="#" @click.prevent="emit('settings')">{{ src.source === "workers" ? $t('改用自己的 Key') : $t('改设置') }}</a></template></div>

        <div class="group">
          <label class="head">{{ $t('总结哪些消息') }}</label>
          <label v-if="unreadIds.length" class="opt"><input v-model="range" type="radio" value="unread" name="range" /><T msg="打开这个群时还没读的 {s1} 条"><template #s1><b>{{ unreadIds.length }}</b></template></T></label>
          <label v-for="n in counts" :key="n" class="opt"><input v-model="range" type="radio" :value="n" name="range" />{{ n === all.length ? $t('全部 {n} 条', { n }) : $t('最近 {n} 条', { n }) }}</label>
        </div>
        <div class="group">
          <label class="head">{{ $t('摘要给谁看') }}</label>
          <label class="opt"><input v-model="where" type="radio" value="me" name="where" />{{ $t('只给我看') }}<span class="muted">{{ $t('（群里不会出现任何东西；看完还可以再发到群里）') }}</span></label>
          <label class="opt"><input v-model="where" type="radio" value="group" name="where" />{{ $t('发到群里') }}<span class="muted">{{ $t('（加密发送；大家能看到是哪些消息发给了 AI）') }}</span></label>
        </div>
        <div v-if="client?.timer" class="warn small">
          <Timer :size="14" /> <T msg="本群开启了消息定时消失（{timer}）。发给 AI 的消息到了时间{s1}：它们已经离开 Veil，由 AI 服务方按它的政策处理。" :p="{ timer: timerText(client.timer) }"><template #s1><b>{{ $t('删不掉') }}</b></template></T>
        </div>
        <div class="row actions">
          <span class="grow muted small">{{ $t('文字消息和之前的 AI 回答才会发送，最多 {max} 条。', { max: SUMMARY_MAX }) }}</span>
          <button type="button" @click="emit('close')">{{ $t('取消') }}</button>
          <button id="summaryGo" class="primary" :disabled="!ids.length" @click="run">{{ $t('总结 {n} 条', { n: ids.length }) }}</button>
        </div>
      </template>

      <template v-else>
        <div class="small muted">
          {{ $t('{model} · {n} 条消息 ·', { model: result?.model ?? src.cfg.model, n: result ? result.ids.length : ids.length }) }}
          <span id="summaryScope">{{ posted ? $t('已发到群里') : $t('只有你看得到') }}</span>
        </div>
        <div id="summaryText" class="out" :class="{ busy: stage === 'run' }"><MessageText v-if="text" :text="text" :live="stage === 'run'" hosts /><template v-else>{{ error ? "" : $t('正在总结…') }}</template></div>
        <div v-if="error" id="summaryError" class="err small">{{ error }}</div>
        <div class="row actions">
          <span class="grow"></span>
          <button v-if="stage === 'run'" type="button" @click="ctl?.abort()">{{ $t('停止') }}</button>
          <template v-else>
            <button v-if="!result" type="button" @click="stage = 'pick'">{{ $t('返回') }}</button>
            <button v-if="result" type="button" @click="copy">{{ $t('复制') }}</button>
            <button v-if="result && !posted" id="summaryPost" type="button" @click="postNow">{{ $t('发到群里') }}</button>
            <button id="summaryClose" class="primary" type="button" @click="emit('close')">{{ $t('完成') }}</button>
          </template>
        </div>
      </template>
    </section>
  </div>
</template>

<style scoped>
.dialog { max-width: 560px; max-height: 88vh; }
.group { display: flex; flex-direction: column; gap: .3rem; }
.head { font-weight: 600; font-size: 13px; }
.opt { display: flex; gap: .45rem; align-items: baseline; cursor: pointer; flex-wrap: wrap; }
.opt input { transform: translateY(2px); }
.opt .muted { font-size: 13px; }
.out { white-space: pre-wrap; word-break: break-word; background: var(--side-hover); border-radius: 14px; padding: .7rem .9rem; overflow-y: auto; min-height: 5rem; max-height: 52vh; line-height: 1.6; }
.out.busy { color: var(--muted); }
</style>
