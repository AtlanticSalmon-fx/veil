<script setup lang="ts">
import { shorten } from "../../src/shared/chat.js";
import { plainOf } from "../../src/shared/markdown.js";
import { computed, ref } from "vue";
import { AI_DEFAULTS, aiHost, isOfficialAnthropic, stripMention } from "../../src/client/ai.js";
import type { ChatMessage } from "../../src/client/veil.js";
import { aiSourceFor, nameOf, room, ui } from "../session.js";
import { Bot, Timer, TriangleAlert } from "@lucide/vue";
import { timerText } from "../../src/client/veil.js";
import { $t } from "../i18n/index.js";
import T from "../i18n/T.vue";


const props = defineProps<{ roomId: string; typed: string; messages: ChatMessage[] }>();
const src = computed(
  () => (void ui.tick, void ui.ai.hasKey, void ui.ai.model, void ui.ai.provider, void ui.workersAi.available, aiSourceFor(props.roomId)),
);
const sourceLabel = (s: string) => (s === "team" ? $t("用群主共享的 Key") : s === "personal" ? $t("用你自己的 Key") : s === "workers" ? $t("用本站自带的 Workers AI，不需要 Key") : "");
const client = computed(() => (void ui.tick, room(props.roomId)?.client));
const emit = defineEmits<{ confirm: [shared: string[]]; close: []; settings: [] }>();

/** Recent messages the member may share, newest last. Files are never sent. */
const candidates = computed(() => props.messages.filter((m) => m.kind === "text" || m.kind === "ai").slice(-30));
const picked = ref<string[]>([]);
const question = computed(() => stripMention(props.typed));
const host = computed(() => aiHost(src.value.cfg));
const vendor = computed(() => (isOfficialAnthropic(src.value.cfg) ? "Anthropic" : src.value.cfg.provider === "workers" ? "Cloudflare" : host.value));

function pickLast(n: number) {
  picked.value = candidates.value.slice(-n).map((m) => m.id);
}
const preview = (t: string) => shorten(plainOf(t), 120);
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <div id="aiConfirm" class="dialog">
      <h3 class="title"><Bot />{{ $t('问 AI') }}</h3>

      <template v-if="src.source === 'none'">
        <p>{{ $t('本群没有共享的 AI Key，你自己也还没有设置。可以请群主在「成员」里设置共享 Key，或者先用你自己的 Key。') }}</p>
        <div class="row actions">
          <span class="grow"></span>
          <button type="button" @click="emit('close')">{{ $t('取消') }}</button>
          <button id="aiOpenSettings" class="primary" @click="emit('settings')">{{ $t('去设置') }}</button>
        </div>
      </template>

      <template v-else>
        <div id="aiWarning" class="warn small">
          <template v-if="src.source === 'workers'">
            <TriangleAlert /><b>{{ $t('这条内容会离开加密范围。') }}</b><T msg="下面的提问和你勾选的消息会以明文经过 {s1}，交给 {s2} 上的模型处理（服务器不保存、不记录内容）。"><template #s1><b>{{ $t('本站的 Veil 服务器') }}</b></template><template #s2><b>Cloudflare</b></template></T>
          </template>
          <template v-else>
            <TriangleAlert /><b>{{ $t('这条内容会离开加密范围。') }}</b><T msg="下面的提问和你勾选的消息会以明文发给 {s1}（{host}），由对方按它的数据政策处理。请求从你的浏览器直接发出，用{x}的 API Key，不经过 Veil 服务器。" :p="{ host, x: src.source === 'team' ? $t('群主共享') : $t('你自己') }"><template #s1><b>{{ vendor }}</b></template></T>
          </template>
          {{ $t('AI 的回答会加密后发到群里，群成员能看到你发给 AI 的是哪几条消息。') }}
        </div>

        <div class="small muted">
          <T msg="模型：{s1} ·"><template #s1><b id="aiModelName">{{ src.cfg.model }}</b></template></T>
          <span id="aiKeySource">{{ sourceLabel(src.source) }}</span>
          <template v-if="src.source !== 'team'"> · <a href="#" @click.prevent="emit('settings')">{{ src.source === "workers" ? $t('改用自己的 Key') : $t('改设置') }}</a></template>
        </div>

        <label>{{ $t('提问') }}</label>
        <div class="q">{{ question || $t('（只有 @AI，没有问题文字）') }}</div>

        <div class="row">
          <label class="grow">{{ $t('附带上下文（默认不带，只发提问）') }}</label>
          <button type="button" class="link small" @click="pickLast(5)">{{ $t('最近 5 条') }}</button>
          <button type="button" class="link small" @click="picked = []">{{ $t('清空') }}</button>
        </div>
        <ul id="aiContext" class="ctx">
          <li v-for="m in candidates" :key="m.id">
            <label class="opt">
              <input v-model="picked" type="checkbox" :value="m.id" />
              <span class="who">{{ m.kind === "ai" ? "AI" : m.sender === ui.me?.name ? $t('我') : client ? nameOf(client, m.sender) : m.sender }}</span>
              <span class="grow txt">{{ preview(m.text) }}</span>
            </label>
          </li>
          <li v-if="!candidates.length" class="muted small">{{ $t('没有可选的消息') }}</li>
        </ul>
        <p class="muted small">{{ $t('附件不会发给 AI。已选 {n} 条。', { n: picked.length }) }}</p>
        <div v-if="client?.timer" id="aiTimerWarning" class="warn small">
          <Timer :size="14" /> <T msg="本群开启了消息定时消失（{timer}）。发给 AI 的提问和勾选的消息到了时间{s1}：它们已经离开 Veil，由 AI 服务方按它的政策处理。AI 的回答发回群里后照样到时消失。" :p="{ timer: timerText(client.timer) }"><template #s1><b>{{ $t('删不掉') }}</b></template></T>
        </div>

        <div class="row actions">
          <span class="grow"></span>
          <button type="button" @click="emit('close')">{{ $t('取消') }}</button>
          <button id="aiSend" class="primary" @click="emit('confirm', [...picked])">{{ isOfficialAnthropic(src.cfg) ? $t('发送给 Claude') : $t('发送给 AI') }}</button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.dialog { max-width: 560px; }
.dialog label { font-weight: 600; font-size: 13px; }
.q { white-space: pre-wrap; word-break: break-word; background: var(--side-hover); border-radius: 12px; padding: .45rem .7rem; max-height: 8rem; overflow-y: auto; }
.ctx { list-style: none; margin: 0; padding: .3rem; border: 1px solid var(--line); border-radius: 8px; max-height: 16rem; overflow-y: auto; }
.ctx li { padding: .15rem .2rem; }
.title { display: flex; align-items: center; gap: .4rem; }
.opt { display: flex; gap: .45rem; align-items: baseline; font-weight: normal !important; cursor: pointer; }
.who { color: var(--muted); white-space: nowrap; font-size: 13px; }
.txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.actions { margin-top: .6rem; }
</style>
