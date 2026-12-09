<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { AI_DEFAULTS, type AiProvider } from "../../src/client/ai.js";
import { forgetAiKey, guard, saveAiSettings, toast, ui } from "../session.js";

const emit = defineEmits<{ close: [] }>();

const provider = ref<AiProvider>(ui.ai.provider);
const baseUrl = ref(ui.ai.baseUrl);
const model = ref(ui.ai.model);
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
    await saveAiSettings({ provider: provider.value, baseUrl: baseUrl.value, model: model.value, apiKey: apiKey.value, remember: remember.value });
    apiKey.value = "";
    toast("AI 设置已保存");
    emit("close");
  } finally {
    busy.value = false;
  }
});

const forget = guard(async () => {
  await forgetAiKey();
  remember.value = false;
  toast("已删除这台设备上的 API Key");
});
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <form id="aiSettings" class="dialog card" @submit.prevent="save">
      <h3>AI 设置</h3>
      <p class="muted small">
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
        :placeholder="ui.ai.hasKey ? '已设置（留空表示不改）' : provider === 'anthropic' ? 'sk-ant-…' : 'sk-…'"
      />
      <label class="opt remember">
        <input id="aiRemember" v-model="remember" type="checkbox" />
        记住在这台设备上
      </label>
      <p class="muted small hint">
        不勾选：Key 只在内存里，关掉或刷新页面就没了。勾选：Key 加密后存在本机浏览器里（和聊天记录用同一把不可导出的密钥），
        能防止浏览器数据被拷走后直接读出，但本页面里运行的代码仍然能用它。建议给 Veil 单独建一个 Key 并设好额度上限。
      </p>

      <div class="row actions">
        <button v-if="ui.ai.hasKey" id="aiForget" type="button" class="danger" @click="forget">删除 Key</button>
        <span class="grow"></span>
        <button type="button" @click="emit('close')">取消</button>
        <button id="aiSave" class="primary" :disabled="busy">保存</button>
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
</style>
