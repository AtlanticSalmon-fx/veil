<script setup lang="ts">
import { computed, ref } from "vue";
import { AI_DEFAULTS, aiHost, stripMention } from "../../src/client/ai.js";
import type { ChatMessage } from "../../src/client/veil.js";
import { aiSourceFor, nameOf, room, ui } from "../session.js";
import { Bot, Timer, TriangleAlert } from "@lucide/vue";
import { timerText } from "../../src/client/veil.js";


const props = defineProps<{ roomId: string; typed: string; messages: ChatMessage[] }>();
const src = computed(
  () => (void ui.tick, void ui.ai.hasKey, void ui.ai.model, void ui.ai.provider, void ui.workersAi.available, aiSourceFor(props.roomId)),
);
const sourceLabel: Record<string, string> = { team: "用群主共享的 Key", personal: "用你自己的 Key", workers: "用本站自带的 Workers AI，不需要 Key" };
const client = computed(() => (void ui.tick, room(props.roomId)?.client));
const emit = defineEmits<{ confirm: [shared: string[]]; close: []; settings: [] }>();

/** Recent messages the member may share, newest last. Files are never sent. */
const candidates = computed(() => props.messages.filter((m) => m.kind === "text" || m.kind === "ai").slice(-30));
const picked = ref<string[]>([]);
const question = computed(() => stripMention(props.typed));
const host = computed(() => aiHost(src.value.cfg));
const vendor = computed(() => (src.value.cfg.provider === "anthropic" ? "Anthropic" : src.value.cfg.provider === "workers" ? "Cloudflare" : host.value));

function pickLast(n: number) {
  picked.value = candidates.value.slice(-n).map((m) => m.id);
}
const preview = (t: string) => (t.length > 120 ? t.slice(0, 120) + "…" : t);
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <div id="aiConfirm" class="dialog card">
      <h3 class="title"><Bot />问 AI</h3>

      <template v-if="src.source === 'none'">
        <p>本群没有共享的 AI Key，你自己也还没有设置。可以请群主在「成员」里设置共享 Key，或者先用你自己的 Key。</p>
        <div class="row actions">
          <span class="grow"></span>
          <button type="button" @click="emit('close')">取消</button>
          <button id="aiOpenSettings" class="primary" @click="emit('settings')">去设置</button>
        </div>
      </template>

      <template v-else>
        <div id="aiWarning" class="warn small">
          <template v-if="src.source === 'workers'">
            <TriangleAlert /><b>这条内容会离开加密范围。</b>下面的提问和你勾选的消息会以明文经过 <b>本站的 Veil 服务器</b>，交给 <b>Cloudflare</b> 上的模型处理
            （服务器不保存、不记录内容）。
          </template>
          <template v-else>
            <TriangleAlert /><b>这条内容会离开加密范围。</b>下面的提问和你勾选的消息会以明文发给 <b>{{ vendor }}</b>（{{ host }}），
            由对方按它的数据政策处理。请求从你的浏览器直接发出，用{{ src.source === "team" ? "群主共享" : "你自己" }}的 API Key，不经过 Veil 服务器。
          </template>
          AI 的回答会加密后发到群里，群成员能看到你发给 AI 的是哪几条消息。
        </div>

        <div class="small muted">
          模型：<b id="aiModelName">{{ src.cfg.model }}</b> ·
          <span id="aiKeySource">{{ sourceLabel[src.source] }}</span>
          <template v-if="src.source !== 'team'"> · <a href="#" @click.prevent="emit('settings')">{{ src.source === "workers" ? "改用自己的 Key" : "改设置" }}</a></template>
        </div>

        <label>提问</label>
        <div class="q">{{ question || "（只有 @AI，没有问题文字）" }}</div>

        <div class="row">
          <label class="grow">附带上下文（默认不带，只发提问）</label>
          <button type="button" class="link small" @click="pickLast(5)">最近 5 条</button>
          <button type="button" class="link small" @click="picked = []">清空</button>
        </div>
        <ul id="aiContext" class="ctx">
          <li v-for="m in candidates" :key="m.id">
            <label class="opt">
              <input v-model="picked" type="checkbox" :value="m.id" />
              <span class="who">{{ m.kind === "ai" ? "AI" : m.sender === ui.me?.name ? "我" : client ? nameOf(client, m.sender) : m.sender }}</span>
              <span class="grow txt">{{ preview(m.text) }}</span>
            </label>
          </li>
          <li v-if="!candidates.length" class="muted small">没有可选的消息</li>
        </ul>
        <p class="muted small">附件不会发给 AI。已选 {{ picked.length }} 条。</p>
        <div v-if="client?.timer" id="aiTimerWarning" class="warn small">
          <Timer :size="14" /> 本群开启了消息定时消失（{{ timerText(client.timer) }}）。发给 AI 的提问和勾选的消息到了时间<b>删不掉</b>：
          它们已经离开 Veil，由 AI 服务方按它的政策处理。AI 的回答发回群里后照样到时消失。
        </div>

        <div class="row actions">
          <span class="grow"></span>
          <button type="button" @click="emit('close')">取消</button>
          <button id="aiSend" class="primary" @click="emit('confirm', [...picked])">{{ src.cfg.provider === "anthropic" ? "发送给 Claude" : "发送给 AI" }}</button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, .35); display: flex; align-items: center; justify-content: center; z-index: 20; padding: 1rem; }
.dialog { width: 100%; max-width: 560px; max-height: 90vh; overflow-y: auto; margin: 0; display: flex; flex-direction: column; gap: .45rem; }
.dialog label { font-weight: 600; font-size: 13px; }
.warn { background: #fff4e5; color: #6b3d00; border: 1px solid #f5c27a; border-radius: 8px; padding: .55rem .75rem; }
@media (prefers-color-scheme: dark) { .warn { background: #3a2a10; color: #ffd9a0; border-color: #7a5418; } }
.q { white-space: pre-wrap; word-break: break-word; background: var(--bg); border-radius: 8px; padding: .45rem .7rem; max-height: 8rem; overflow-y: auto; }
.ctx { list-style: none; margin: 0; padding: .3rem; border: 1px solid var(--line); border-radius: 8px; max-height: 16rem; overflow-y: auto; }
.ctx li { padding: .15rem .2rem; }
.title { display: flex; align-items: center; gap: .4rem; }
.opt { display: flex; gap: .45rem; align-items: baseline; font-weight: normal !important; cursor: pointer; }
.who { color: var(--muted); white-space: nowrap; font-size: 13px; }
.txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.actions { margin-top: .6rem; }
</style>
