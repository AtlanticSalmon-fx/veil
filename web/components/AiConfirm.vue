<script setup lang="ts">
import { computed, ref } from "vue";
import { AI_DEFAULTS, aiHost, stripMention } from "../../src/client/ai.js";
import type { ChatMessage } from "../../src/client/veil.js";
import { ui } from "../session.js";

const props = defineProps<{ typed: string; messages: ChatMessage[] }>();
const emit = defineEmits<{ confirm: [shared: string[]]; close: []; settings: [] }>();

/** Recent messages the member may share, newest last. Files are never sent. */
const candidates = computed(() => props.messages.filter((m) => m.kind === "text" || m.kind === "ai").slice(-30));
const picked = ref<string[]>([]);
const question = computed(() => stripMention(props.typed));
const host = computed(() => aiHost({ provider: ui.ai.provider, baseUrl: ui.ai.baseUrl, model: "", apiKey: "" }));
const vendor = computed(() => (ui.ai.provider === "anthropic" ? "Anthropic" : host.value));

function pickLast(n: number) {
  picked.value = candidates.value.slice(-n).map((m) => m.id);
}
const preview = (t: string) => (t.length > 120 ? t.slice(0, 120) + "…" : t);
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <div id="aiConfirm" class="dialog card">
      <h3>🤖 问 AI</h3>

      <template v-if="!ui.ai.hasKey">
        <p>还没有设置 AI 的 API Key。设置好以后再发送。</p>
        <div class="row actions">
          <span class="grow"></span>
          <button type="button" @click="emit('close')">取消</button>
          <button id="aiOpenSettings" class="primary" @click="emit('settings')">去设置</button>
        </div>
      </template>

      <template v-else>
        <div id="aiWarning" class="warn small">
          ⚠️ <b>这条内容会离开加密范围。</b>下面的提问和你勾选的消息会以明文发给 <b>{{ vendor }}</b>（{{ host }}），
          由对方按它的数据政策处理。请求从你的浏览器直接发出，用你的 API Key，不经过 Veil 服务器。
          AI 的回答会加密后发到群里，群成员能看到你发给 AI 的是哪几条消息。
        </div>

        <div class="small muted">模型：<b id="aiModelName">{{ ui.ai.model }}</b> · <a href="#" @click.prevent="emit('settings')">改设置</a></div>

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
              <span class="who">{{ m.kind === "ai" ? "🤖 AI" : m.sender === ui.me?.name ? "我" : m.sender }}</span>
              <span class="grow txt">{{ preview(m.text) }}</span>
            </label>
          </li>
          <li v-if="!candidates.length" class="muted small">没有可选的消息</li>
        </ul>
        <p class="muted small">附件不会发给 AI。已选 {{ picked.length }} 条。</p>

        <div class="row actions">
          <span class="grow"></span>
          <button type="button" @click="emit('close')">取消</button>
          <button id="aiSend" class="primary" @click="emit('confirm', [...picked])">发送给 {{ ui.ai.provider === "anthropic" ? "Claude" : "AI" }}</button>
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
.opt { display: flex; gap: .45rem; align-items: baseline; font-weight: normal !important; cursor: pointer; }
.who { color: var(--muted); white-space: nowrap; font-size: 13px; }
.txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.actions { margin-top: .6rem; }
</style>
