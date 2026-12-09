<script setup lang="ts">
import { ui } from "./session.js";
import AuthScreen from "./components/AuthScreen.vue";
import PhraseScreen from "./components/PhraseScreen.vue";
import UnlockScreen from "./components/UnlockScreen.vue";
import ChatScreen from "./components/ChatScreen.vue";
import LinkScreen from "./components/LinkScreen.vue";
import VeilLogo from "./components/VeilLogo.vue";

const reload = () => (location.href = location.pathname);
</script>

<template>
  <ChatScreen v-if="ui.view === 'chat'" />
  <main v-else class="center">
    <div class="brand">
      <VeilLogo class="logo" :size="40" />
      <div>
        <h1>Veil</h1>
        <p class="muted">端到端加密的团队聊天</p>
      </div>
    </div>
    <p v-if="ui.error" id="authError" class="err">{{ ui.error }}</p>
    <p v-if="ui.view === 'loading'" class="muted">加载中…</p>
    <AuthScreen v-else-if="ui.view === 'auth'" />
    <PhraseScreen v-else-if="ui.view === 'phrase'" />
    <UnlockScreen v-else-if="ui.view === 'unlock'" />
    <LinkScreen v-else-if="ui.view === 'link'" />
    <section v-else-if="ui.view === 'revoked'" id="revokedView" class="card">
      <h3>这台设备已被移除</h3>
      <p class="muted small">你在另一台设备上移除了它。它已退出登录，并离开了所有的群；这台设备上的密钥和聊天记录已清除。</p>
      <p class="muted small">要重新使用这个浏览器，请登录后作为新设备添加。</p>
      <button @click="reload">好的</button>
    </section>
  </main>
</template>

<style>
:root {
  --bg: #f6f7f9;
  --panel: #ffffff;
  --line: #e4e6eb;
  --text: #1d2129;
  --muted: #6b7280;
  --accent: #4f46e5;
  --accent-soft: #eef0ff;
  --mine: #4f46e5;
  --danger: #c62828;
  --radius: 10px;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #111318;
    --panel: #1a1d24;
    --line: #2a2e38;
    --text: #e7e9ee;
    --muted: #9aa1ad;
    --accent: #818cf8;
    --accent-soft: #252a45;
    --mine: #5b5bd6;
    --danger: #ef5350;
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
html, body, #app { height: 100%; margin: 0; }
body { font: 15px/1.5 system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--text); }
button, input, textarea { font: inherit; color: inherit; }
button {
  border: 1px solid var(--line); background: var(--panel); border-radius: 8px; padding: .45rem .9rem; cursor: pointer;
}
button:hover:not(:disabled) { border-color: var(--accent); }
button:disabled { opacity: .5; cursor: default; }
button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
button.danger { color: var(--danger); }
button.link { border: none; background: none; padding: .2rem .4rem; color: var(--accent); }
input, textarea { border: 1px solid var(--line); background: var(--panel); border-radius: 8px; padding: .45rem .7rem; outline: none; }
input:focus, textarea:focus { border-color: var(--accent); }
textarea { width: 100%; resize: vertical; }
.muted { color: var(--muted); }
.small { font-size: 13px; }
.err { color: var(--danger); }
.row { display: flex; gap: .5rem; align-items: center; }
.grow { flex: 1; min-width: 0; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 1.1rem 1.25rem; margin: 1rem 0; }
.card h3 { margin: 0 0 .6rem; font-size: 16px; }
.center { max-width: 560px; margin: 0 auto; padding: 2.5rem 1rem; }
.brand { display: flex; gap: .8rem; align-items: center; margin-bottom: 1rem; }
.brand h1 { margin: 0; font-size: 26px; }
.brand p { margin: 0; }
.logo { color: var(--accent); flex-shrink: 0; }
/* 图标统一用 lucide 线条图标，跟随文字大小和颜色；界面里不要用 emoji */
svg.lucide { width: 1.15em; height: 1.15em; vertical-align: -.2em; flex-shrink: 0; }
.ico-btn { display: inline-flex; align-items: center; gap: .3rem; }
.warn svg.lucide { margin-right: .3rem; }
.badge { font-size: 11px; padding: 0 .4rem; border-radius: 999px; background: var(--accent-soft); color: var(--accent); white-space: nowrap; }
[hidden] { display: none !important; }
</style>
