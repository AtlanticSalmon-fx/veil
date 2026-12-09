<script setup lang="ts">
import { ref } from "vue";
import { guard, login, recover, register } from "../session.js";

const regName = ref("");
const recName = ref("");
const recPhrase = ref("");
const busy = ref(false);

const run = (fn: () => Promise<unknown>) =>
  guard(async () => {
    busy.value = true;
    try {
      await fn();
    } finally {
      busy.value = false;
    }
  })();

const doLogin = () => run(login);
const doRegister = () => run(() => register(regName.value.trim()));
const doRecover = () =>
  run(async () => {
    await recover(recName.value.trim(), recPhrase.value);
    recPhrase.value = "";
  });
</script>

<template>
  <section id="authView">
    <div class="card">
      <h3>登录</h3>
      <button id="login" class="primary" :disabled="busy" @click="doLogin">用 passkey 登录</button>
    </div>
    <div class="card">
      <h3>注册</h3>
      <form class="row" @submit.prevent="doRegister">
        <input id="regName" v-model="regName" class="grow" placeholder="用户名（小写字母、数字、- _）" autocomplete="username" />
        <button id="register" :disabled="busy || !regName.trim()">创建账号</button>
      </form>
      <p class="muted small">会在你的设备上创建一个 passkey（指纹、面容或 PIN），并生成 24 个词的恢复密钥。</p>
    </div>
    <div class="card small muted">
      已经在别的设备上用 Veil？在那台设备上点左上角的设备图标，再点「添加新设备」，用这台设备扫二维码或打开链接，就能把这里添加为你的新设备。
    </div>
    <details class="card">
      <summary>passkey 丢了？用恢复密钥找回</summary>
      <div class="row" style="margin: .7rem 0 .5rem"><input id="recName" v-model="recName" class="grow" placeholder="用户名" /></div>
      <textarea id="recPhrase" v-model="recPhrase" rows="3" placeholder="24 个词，用空格隔开"></textarea>
      <div class="row" style="margin-top: .5rem">
        <button id="recover" :disabled="busy" @click="doRecover">找回并绑定新 passkey</button>
      </div>
    </details>
  </section>
</template>
