<script setup lang="ts">
import { defineAsyncComponent, watchEffect } from "vue";
import { ui } from "./session.js";
import AuthScreen from "./components/AuthScreen.vue";
import PhraseScreen from "./components/PhraseScreen.vue";
import UnlockScreen from "./components/UnlockScreen.vue";
import ChatSkeleton from "./components/ChatSkeleton.vue";
import LinkScreen from "./components/LinkScreen.vue";
import SsoRegisterScreen from "./components/SsoRegisterScreen.vue";
import SsoLinkScreen from "./components/SsoLinkScreen.vue";
import VeilLogo from "./components/VeilLogo.vue";
import LangSwitch from "./components/LangSwitch.vue";
import OpenInApp from "./components/OpenInApp.vue";
import { $t } from "./i18n/index.js";

// The chat screen and everything in it is a separate file, fetched once
// signed in (or in the background while the sign-in page is up).
const ChatScreen = defineAsyncComponent({ loader: () => import("./components/ChatScreen.vue"), loadingComponent: ChatSkeleton, delay: 0 });

const reload = () => (location.href = location.pathname);
// A public demo (DEMO=on on the server): a thin notice above everything.
watchEffect(() => document.documentElement.classList.toggle("demo", !!ui.registration.demo));
</script>

<template>
  <p v-if="ui.registration.demo" id="demoBanner" class="demo-banner">
    <span class="demo-text">{{ $t('演示站：所有数据每天清空，请不要存放真实内容') }}</span>
    <a id="demoAbout" href="/about">{{ $t('了解 Veil') }}</a>
  </p>
  <OpenInApp />
  <ChatScreen v-if="ui.view === 'chat'" />
  <main v-else class="center">
    <div class="brand">
      <VeilLogo class="logo" :size="52" />
      <h1>Veil</h1>
      <p class="muted">{{ $t('端到端加密的团队聊天') }}</p>
    </div>
    <p v-if="ui.error" id="authError" class="err">{{ ui.error }}</p>
    <p v-if="ui.view === 'loading'" class="muted">{{ $t('加载中…') }}</p>
    <AuthScreen v-else-if="ui.view === 'auth'" />
    <PhraseScreen v-else-if="ui.view === 'phrase'" />
    <UnlockScreen v-else-if="ui.view === 'unlock'" />
    <LinkScreen v-else-if="ui.view === 'link'" />
    <SsoRegisterScreen v-else-if="ui.view === 'ssoRegister'" />
    <SsoLinkScreen v-else-if="ui.view === 'ssoLink'" />
    <section v-else-if="ui.view === 'revoked'" id="revokedView" class="card">
      <h3>{{ $t('这台设备已被移除') }}</h3>
      <p class="muted small">{{ $t('你在另一台设备上移除了它。它已退出登录，并离开了所有的群；这台设备上的密钥和聊天记录已清除。') }}</p>
      <p class="muted small">{{ $t('要重新使用这个浏览器，请登录后作为新设备添加。') }}</p>
      <button @click="reload">{{ $t('好的') }}</button>
    </section>
    <p class="lang-row"><LangSwitch /></p>
  </main>
</template>

<style scoped>
.lang-row { display: flex; justify-content: center; margin: 1.4rem 0 0; }
</style>

