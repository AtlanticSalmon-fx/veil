<script setup lang="ts">
import { ref } from "vue";
import { guard, logout, ui, unlock } from "../session.js";

const phrase = ref("");
const go = guard(async () => {
  await unlock(phrase.value);
  phrase.value = "";
});
const out = guard(logout);
</script>

<template>
  <section id="unlockView" class="card">
    <h3>在这个浏览器上恢复身份</h3>
    <p class="muted small">
      你已登录为 <b>{{ ui.me?.name }}</b>，但这个浏览器里还没有你的身份密钥。输入 24 个词的恢复密钥，它只在本地使用，不会发给服务器。
    </p>
    <p class="muted small">注意：换了浏览器后，之前的聊天记录不在这里；群主或管理员需要把你重新加进群。</p>
    <textarea id="unlockPhrase" v-model="phrase" rows="3" placeholder="24 个词，用空格隔开"></textarea>
    <div class="row" style="margin-top: .5rem">
      <button id="unlock" class="primary" @click="go">恢复</button>
      <span class="grow"></span>
      <button class="link" @click="out">退出登录</button>
    </div>
  </section>
</template>
