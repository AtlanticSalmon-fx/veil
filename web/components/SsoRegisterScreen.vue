<script setup lang="ts">
// Back from the identity provider, and nobody has this provider account yet
// (session.ts start): make the Veil account. Like the passkey registration on
// the sign-in page, without the passkey, the invite and the human check.
import { ref } from "vue";
import { ChevronRight } from "@lucide/vue";
import { guard, ssoName, ssoRegister } from "../session.js";
import { $t } from "../i18n/index.js";

const displayName = ref("");
const username = ref("");
const busy = ref(false);
const go = guard(async () => {
  busy.value = true;
  try {
    await ssoRegister(username.value.trim().toLowerCase(), displayName.value);
  } finally {
    busy.value = false;
  }
});
const cancel = () => (location.href = location.pathname);
</script>

<template>
  <section id="ssoRegisterView">
    <div class="card">
      <h3>{{ $t('创建你的 Veil 账号') }}</h3>
      <p class="muted small">{{ $t('{name}登录成功，这是你第一次来。接下来会在这台设备上生成 24 个词的恢复密钥：读消息靠它，{name}和服务器都拿不到。', { name: ssoName() }) }}</p>
      <form @submit.prevent="go">
        <input id="ssoDisplayName" v-model="displayName" class="wide" :placeholder="$t('显示名（可选，只有群成员看得到）')" maxlength="40" autocomplete="off" />
        <details id="ssoUsernameBox" class="small fold">
          <summary class="muted"><ChevronRight class="chev" :size="14" />{{ $t('改用自己起的用户名') }}</summary>
          <input id="ssoRegName" v-model="username" class="wide" :placeholder="$t('用户名（小写字母、数字、- _，3 到 32 位）')" autocomplete="username" />
          <p class="muted">{{ $t('用户名好记，但别人也能猜到、试出来；随机 ID 不会暴露你是谁。留空就用随机 ID。') }}</p>
        </details>
        <button id="ssoRegister" class="primary block" :disabled="busy">{{ $t('创建账号') }}</button>
      </form>
      <button class="link small cancel" @click="cancel">{{ $t('取消') }}</button>
    </div>
  </section>
</template>

<style scoped>
.wide { width: 100%; min-height: 42px; }
form > * + * { margin-top: .6rem; }
form .fold { margin: .6rem 0; }
.fold > summary { list-style: none; display: flex; align-items: center; gap: .3rem; font-weight: 500; }
.fold > summary::-webkit-details-marker { display: none; }
.fold .chev { transition: transform .15s; color: var(--muted); }
.fold[open] .chev { transform: rotate(90deg); }
.fold[open] > summary { margin-bottom: .6rem; }
.cancel { margin-top: .8rem; }
</style>
