<script setup lang="ts">
// "Catch me up": pick a stretch of the chat (by default what was unread),
// have the room's AI summarize it. The result shows only here; the member
// may then post it to the group.
import { computed, onBeforeUnmount, ref } from "vue";
import { aiHost, SUMMARY_MAX } from "../../src/client/ai.js";
import { timerText, type ChatMessage } from "../../src/client/veil.js";
import { aiSourceFor, dismissUnread, guard, postSummary, room, summarizable, summarize, toast, ui, unreadWhenOpened } from "../session.js";
import { Sparkles, Timer, TriangleAlert, X } from "@lucide/vue";

const props = defineProps<{ roomId: string; messages: ChatMessage[] }>();
const emit = defineEmits<{ close: []; settings: [] }>();

const client = computed(() => (void ui.tick, room(props.roomId)?.client));
const src = computed(
  () => (void ui.tick, void ui.ai.hasKey, void ui.ai.model, void ui.ai.provider, void ui.workersAi.available, aiSourceFor(props.roomId)),
);
const host = computed(() => aiHost(src.value.cfg));
const vendor = computed(() => (src.value.cfg.provider === "anthropic" ? "Anthropic" : src.value.cfg.provider === "workers" ? "Cloudflare" : host.value));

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
    error.value = `没有发到群里：${e instanceof Error ? e.message : e}`;
  }
}
const postNow = guard(post);

const copy = guard(async () => {
  await navigator.clipboard.writeText(text.value);
  toast("已复制");
});
</script>

<template>
  <div class="overlay" @click.self="stage === 'pick' && emit('close')">
    <section id="summaryDialog" class="dialog">
      <header class="row">
        <h3 class="grow"><Sparkles :size="18" />AI 摘要</h3>
        <button class="icon-btn" title="关闭" @click="emit('close')"><X /><span class="sr-only">关闭</span></button>
      </header>

      <template v-if="src.source === 'none'">
        <p>本群没有共享的 AI Key，你自己也还没有设置。可以请群主在「成员」里设置共享 Key，或者先用你自己的 Key。</p>
        <div class="row actions">
          <span class="grow"></span>
          <button type="button" @click="emit('close')">取消</button>
          <button class="primary" @click="emit('settings')">去设置</button>
        </div>
      </template>

      <template v-else-if="stage === 'pick'">
        <div id="summaryWarning" class="warn small">
          <template v-if="src.source === 'workers'">
            <TriangleAlert /><b>要总结的消息会离开加密范围。</b>它们会以明文经过 <b>本站的 Veil 服务器</b>，交给 <b>Cloudflare</b> 上的模型处理（服务器不保存、不记录内容）。
          </template>
          <template v-else>
            <TriangleAlert /><b>要总结的消息会离开加密范围。</b>它们会以明文发给 <b>{{ vendor }}</b>（{{ host }}），由对方按它的数据政策处理。
            请求从你的浏览器直接发出，用{{ src.source === "team" ? "群主共享" : "你自己" }}的 API Key，不经过 Veil 服务器。
          </template>
          只发消息的文字和发送者的名字，不发附件。
        </div>
        <div class="small muted">模型：<b>{{ src.cfg.model }}</b><template v-if="src.source !== 'team'"> · <a href="#" @click.prevent="emit('settings')">{{ src.source === "workers" ? "改用自己的 Key" : "改设置" }}</a></template></div>

        <div class="group">
          <label class="head">总结哪些消息</label>
          <label v-if="unreadIds.length" class="opt"><input v-model="range" type="radio" value="unread" name="range" />打开这个群时还没读的 <b>{{ unreadIds.length }}</b> 条</label>
          <label v-for="n in counts" :key="n" class="opt"><input v-model="range" type="radio" :value="n" name="range" />{{ n === all.length ? "全部" : "最近" }} {{ n }} 条</label>
        </div>
        <div class="group">
          <label class="head">摘要给谁看</label>
          <label class="opt"><input v-model="where" type="radio" value="me" name="where" />只给我看<span class="muted">（群里不会出现任何东西；看完还可以再发到群里）</span></label>
          <label class="opt"><input v-model="where" type="radio" value="group" name="where" />发到群里<span class="muted">（加密发送；大家能看到是哪些消息发给了 AI）</span></label>
        </div>
        <div v-if="client?.timer" class="warn small">
          <Timer :size="14" /> 本群开启了消息定时消失（{{ timerText(client.timer) }}）。发给 AI 的消息到了时间<b>删不掉</b>：它们已经离开 Veil，由 AI 服务方按它的政策处理。
        </div>
        <div class="row actions">
          <span class="grow muted small">文字消息和之前的 AI 回答才会发送，最多 {{ SUMMARY_MAX }} 条。</span>
          <button type="button" @click="emit('close')">取消</button>
          <button id="summaryGo" class="primary" :disabled="!ids.length" @click="run">总结 {{ ids.length }} 条</button>
        </div>
      </template>

      <template v-else>
        <div class="small muted">
          {{ result?.model ?? src.cfg.model }} · {{ result ? result.ids.length : ids.length }} 条消息 ·
          <span id="summaryScope">{{ posted ? "已发到群里" : "只有你看得到" }}</span>
        </div>
        <div id="summaryText" class="out" :class="{ busy: stage === 'run' }">{{ text || (error ? "" : "正在总结…") }}</div>
        <div v-if="error" id="summaryError" class="err small">{{ error }}</div>
        <div class="row actions">
          <span class="grow"></span>
          <button v-if="stage === 'run'" type="button" @click="ctl?.abort()">停止</button>
          <template v-else>
            <button v-if="!result" type="button" @click="stage = 'pick'">返回</button>
            <button v-if="result" type="button" @click="copy">复制</button>
            <button v-if="result && !posted" id="summaryPost" type="button" @click="postNow">发到群里</button>
            <button id="summaryClose" class="primary" type="button" @click="emit('close')">完成</button>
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
