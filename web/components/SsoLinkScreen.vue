<script setup lang="ts">
// This deployment requires single sign-on, and the signed-in account is from
// before (session.ts start): it has to be linked to an account at the
// identity provider before it can do anything else. The link is signed with
// the account's identity key, so a browser that does not hold it asks for
// the 24 words (they stay in this browser).
import { onMounted, ref } from "vue";
import { Building2 } from "@lucide/vue";
import { guard, hasIdentityHere, logout, ssoLinkAccount, ssoName, ssoWaitingText, ui } from "../session.js";
import { $t } from "../i18n/index.js";
import T from "../i18n/T.vue";

const phrase = ref("");
const hasKey = ref(true);
const busy = ref(false);
onMounted(async () => (hasKey.value = await hasIdentityHere()));
const go = guard(async () => {
  busy.value = true;
  try {
    await ssoLinkAccount(phrase.value);
  } finally {
    busy.value = false;
  }
});
const out = guard(logout);
</script>

<template>
  <section id="ssoLinkView">
    <div class="card">
      <h3>{{ $t('关联{name}', { name: ssoName() }) }}</h3>
      <p class="muted small">
        <T msg="你已登录为 {s1}。这个站点现在要求用{name}登录：关联一次，之后就用它登录。你的群和聊天记录都不变。" :p="{ name: ssoName() }"><template #s1><b>{{ ui.me?.name }}</b></template></T>
      </p>
      <p class="muted small">{{ $t('关联之后，这个账号的 passkey 会被删除，也不能再只凭恢复密钥找回账号；恢复密钥仍然要留着，新设备读消息靠它。') }}</p>
      <template v-if="!hasKey">
        <p class="muted small">{{ $t('关联要用恢复密钥签名，证明账号是你的。输入 24 个词的恢复密钥；它只在本地使用，不会发给服务器。') }}</p>
        <textarea id="ssoLinkPhrase" v-model="phrase" rows="3" :placeholder="$t('24 个词，用空格隔开')"></textarea>
      </template>
      <p v-if="ui.ssoWaiting" id="ssoWaiting" class="small" role="status">{{ ssoWaitingText() }}</p>
      <div class="row actions">
        <button id="ssoLink" class="primary" :disabled="busy || (!hasKey && !phrase.trim())" @click="go"><Building2 />{{ $t('去关联') }}</button>
        <span class="grow"></span>
        <button class="link" @click="out">{{ $t('退出登录') }}</button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.actions { margin-top: .7rem; }
.actions button svg { margin-right: .35rem; }
</style>
