<script setup lang="ts">
import { ref } from "vue";
import { guard, phraseDone, ui } from "../session.js";

const saved = ref(false);
const done = guard(phraseDone);
</script>

<template>
  <section id="phraseView" class="card">
    <h3>你的恢复密钥</h3>
    <p>请把这 24 个词按顺序抄在纸上，放在安全的地方。<b>它只显示这一次</b>，服务器上没有副本。</p>
    <p class="muted small">换浏览器、清空数据或丢了 passkey 时，只有靠它才能找回你的身份。谁拿到它，谁就能冒充你。</p>
    <p v-if="ui.newId" class="small">你的 Veil ID：<code id="newId">{{ ui.newId }}</code>（以后在左上角的个人资料里随时能看到，找回账号时不需要它）</p>
    <ol id="phrase">
      <li v-for="(w, i) in ui.phrase" :key="i">{{ w }}</li>
    </ol>
    <label class="row"><input id="phraseSaved" v-model="saved" type="checkbox" /> 我已经抄好了</label>
    <p><button id="phraseDone" class="primary" :disabled="!saved" @click="done">继续</button></p>
  </section>
</template>

<style scoped>
#phrase {
  display: grid; grid-template-columns: repeat(4, 1fr); gap: .3rem .75rem; padding: 0; margin: 1rem 0;
  list-style: none; font-family: ui-monospace, monospace; counter-reset: w;
}
#phrase li::before { counter-increment: w; content: counter(w) ". "; color: var(--muted); }
@media (max-width: 480px) { #phrase { grid-template-columns: repeat(3, 1fr); } }
</style>
