<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { AI_DEFAULTS, checkConfig, type AiProvider } from "../../src/client/ai.js";
import { forgetAiKey, guard, room, saveAiSettings, toast, ui } from "../session.js";
import { TriangleAlert } from "@lucide/vue";

/** With `teamRoom`: the owner edits the key shared with that group instead of their own. */
const props = defineProps<{ teamRoom?: string }>();
const emit = defineEmits<{ close: [] }>();
const team = computed(() => (props.teamRoom ? room(props.teamRoom)?.client : undefined));
const current = team.value?.teamAi;

const provider = ref<AiProvider>(props.teamRoom ? current?.provider ?? "anthropic" : ui.ai.provider);
const baseUrl = ref(props.teamRoom ? current?.baseUrl || AI_DEFAULTS.openai.baseUrl : ui.ai.baseUrl);
const model = ref(props.teamRoom ? current?.model ?? AI_DEFAULTS[provider.value].model : ui.ai.model);
const hasKey = computed(() => (props.teamRoom ? !!current : ui.ai.hasKey));
const apiKey = ref("");
const remember = ref(ui.ai.remember);
const busy = ref(false);
const d = computed(() => AI_DEFAULTS[provider.value]);

// Switching provider resets the model to that provider's default.
watch(provider, (p, old) => {
  if (p !== old && !AI_DEFAULTS[p].models.includes(model.value)) model.value = AI_DEFAULTS[p].model;
});

const save = guard(async () => {
  busy.value = true;
  try {
    if (team.value) {
      const apiKey = apiKey_or_current();
      const cfg = { provider: provider.value, baseUrl: provider.value === "openai" ? baseUrl.value.trim() : "", model: model.value.trim(), apiKey };
      checkConfig({ ...cfg, baseUrl: cfg.baseUrl || AI_DEFAULTS[cfg.provider].baseUrl });
      await team.value.setTeamAi(cfg);
      toast("共享 Key 已加密发给群成员");
      emit("close");
      return;
    }
    await saveAiSettings({ provider: provider.value, baseUrl: baseUrl.value, model: model.value, apiKey: apiKey.value, remember: remember.value });
    apiKey.value = "";
    toast("AI 设置已保存");
    emit("close");
  } finally {
    busy.value = false;
  }
});

function apiKey_or_current() {
  return apiKey.value.trim() || current?.apiKey || "";
}

const forget = guard(async () => {
  if (team.value) {
    await team.value.setTeamAi(null);
    toast("已移除本群共享的 Key");
    emit("close");
    return;
  }
  await forgetAiKey();
  remember.value = false;
  toast("已删除这台设备上的 API Key");
});
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <form id="aiSettings" class="dialog card" @submit.prevent="save">
      <h3>{{ teamRoom ? "本群共享的 AI Key" : "我的 AI 设置" }}</h3>
      <p v-if="teamRoom" class="muted small">
        设置后，群里每个人 @AI 时都用这个 Key，不用自己准备。Key 作为一条 MLS 加密消息发给群成员，Veil 服务器看不到；
        以后新加入的成员也会自动收到。
      </p>
      <p v-if="teamRoom" id="teamKeyWarning" class="warn small">
        <TriangleAlert /><b>群成员技术上可以取出这个 Key</b>（它在每个成员的浏览器里），被移出群的人也仍然留着旧 Key。
        请在 AI 服务商那里给它单独建一个 Key、设好额度上限；有人离开后最好换一个新 Key。
      </p>
      <p v-if="!teamRoom && ui.workersAi.available" class="muted small">
        不填也可以用：本站自带 Cloudflare Workers AI（{{ ui.workersAi.model }}），但提问会以明文经过本站服务器。
        填了自己的 Key，请求就从你的浏览器直接发给 AI 服务商，不经过服务器。群主设置了共享 Key 的群会优先用共享 Key。
      </p>
      <p v-else-if="!teamRoom" class="muted small">
        在群里输入 <b>@AI 问题</b> 就能问 AI。请求从你的浏览器直接发给 AI 服务商，用的是你自己的 API Key，
        Veil 服务器看不到 Key，也看不到问题和回答的明文。
      </p>

      <label>服务商</label>
      <div class="row">
        <label class="opt"><input v-model="provider" type="radio" value="anthropic" name="aiProvider" /> {{ AI_DEFAULTS.anthropic.label }}</label>
        <label class="opt"><input v-model="provider" type="radio" value="openai" name="aiProvider" /> {{ AI_DEFAULTS.openai.label }}</label>
      </div>

      <template v-if="provider === 'openai'">
        <label for="aiBaseUrl">接口地址</label>
        <input id="aiBaseUrl" v-model="baseUrl" placeholder="https://api.openai.com/v1" />
        <p class="muted small hint">OpenAI、OpenRouter、DeepSeek 等兼容 Chat Completions 的接口都可以，要求接口允许浏览器直接访问（CORS）。</p>
      </template>

      <label for="aiModel">模型</label>
      <input id="aiModel" v-model="model" list="aiModels" :placeholder="d.model" />
      <datalist id="aiModels">
        <option v-for="m in d.models" :key="m" :value="m" />
      </datalist>

      <label for="aiKey">API Key</label>
      <input
        id="aiKey"
        v-model="apiKey"
        type="password"
        autocomplete="off"
        spellcheck="false"
        :placeholder="hasKey ? '已设置（留空表示不改）' : provider === 'anthropic' ? 'sk-ant-…' : 'sk-…'"
      />
      <label v-if="!teamRoom" class="opt remember">
        <input id="aiRemember" v-model="remember" type="checkbox" />
        记住在这台设备上
      </label>
      <p v-if="!teamRoom" class="muted small hint">
        不勾选：Key 只在内存里，关掉或刷新页面就没了。勾选：Key 加密后存在本机浏览器里（和聊天记录用同一把不可导出的密钥），
        能防止浏览器数据被拷走后直接读出，但本页面里运行的代码仍然能用它。建议给 Veil 单独建一个 Key 并设好额度上限。
      </p>

      <div class="row actions">
        <button v-if="hasKey" id="aiForget" type="button" class="danger" @click="forget">{{ teamRoom ? "移除共享 Key" : "删除 Key" }}</button>
        <span class="grow"></span>
        <button type="button" @click="emit('close')">取消</button>
        <button id="aiSave" class="primary" :disabled="busy">{{ teamRoom ? "加密发给群成员" : "保存" }}</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, .35); display: flex; align-items: center; justify-content: center; z-index: 20; padding: 1rem; }
.dialog { width: 100%; max-width: 480px; max-height: 90vh; overflow-y: auto; margin: 0; display: flex; flex-direction: column; gap: .35rem; }
.dialog > label { font-weight: 600; font-size: 13px; margin-top: .5rem; }
.opt { display: flex; gap: .35rem; align-items: center; font-weight: normal; cursor: pointer; }
.remember { margin-top: .5rem; }
.hint { margin: .1rem 0 0; }
.actions { margin-top: 1rem; }
.warn { background: #fff4e5; color: #6b3d00; border: 1px solid #f5c27a; border-radius: 8px; padding: .5rem .7rem; margin: .3rem 0; }
@media (prefers-color-scheme: dark) { .warn { background: #3a2a10; color: #ffd9a0; border-color: #7a5418; } }
</style>
