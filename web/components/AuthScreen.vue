<script setup lang="ts">
import { ref, watch } from "vue";
import { guard, login, recover, register, ui } from "../session.js";

const displayName = ref("");
const username = ref("");
const recPhrase = ref("");
const joinCode = ref(ui.joinCode);
watch(() => ui.joinCode, (v) => v && (joinCode.value = v));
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
const doRegister = () => run(() => register(username.value.trim().toLowerCase(), displayName.value, joinCode.value));
const doRecover = () =>
  run(async () => {
    await recover(recPhrase.value);
    recPhrase.value = "";
  });
</script>

<template>
  <section id="authView">
    <div v-if="ui.invite" id="inviteNotice" class="card small">
      你打开了一个邀请链接（ID <code>{{ ui.invite }}</code>）。登录或注册之后，可以把对方加进你管理的群。
    </div>
    <div class="card">
      <h3>登录</h3>
      <button id="login" class="primary" :disabled="busy" @click="doLogin">用 passkey 登录</button>
    </div>
    <div class="card">
      <h3>注册</h3>
      <form @submit.prevent="doRegister">
        <div v-if="ui.registration.needInvite" id="joinBox" class="field">
          <input id="joinCode" v-model="joinCode" class="grow" placeholder="邀请码或邀请链接" autocomplete="off" style="width: 100%" />
          <p class="muted small">这个 Veil 只允许受邀请的人注册。请向已经在用的人要一个邀请链接（「个人资料」里可以生成）。</p>
        </div>
        <div class="row">
          <input id="regDisplayName" v-model="displayName" class="grow" placeholder="显示名（可选，只有群成员看得到）" maxlength="40" autocomplete="off" />
          <button id="register" :disabled="busy || (ui.registration.needInvite && !joinCode.trim())">创建账号</button>
        </div>
        <p class="muted small">
          不需要用户名：系统会给你一个随机 ID，别人用它（或你的邀请链接）把你加进群。显示名只在群里加密传递，服务器看不到。
        </p>
        <details id="usernameBox" class="small">
          <summary class="muted">改用自己起的用户名</summary>
          <input id="regName" v-model="username" class="grow" placeholder="用户名（小写字母、数字、- _，3 到 32 位）" autocomplete="username" style="margin-top: .5rem; width: 100%" />
          <p class="muted">用户名好记，但别人也能猜到、试出来；随机 ID 不会暴露你是谁。留空就用随机 ID。</p>
        </details>
      </form>
      <p class="muted small">会在你的设备上创建一个 passkey（指纹、面容或 PIN），并生成 24 个词的恢复密钥。</p>
    </div>
    <div class="card small muted">
      已经在别的设备上用 Veil？在那台设备上点左上角的设备图标，再点「添加新设备」，用这台设备扫二维码或打开链接，就能把这里添加为你的新设备。
    </div>
    <details class="card">
      <summary>passkey 丢了？用恢复密钥找回</summary>
      <p class="muted small">只要 24 个词，不需要记住 ID：恢复密钥本身就能找到你的账号。</p>
      <textarea id="recPhrase" v-model="recPhrase" rows="3" placeholder="24 个词，用空格隔开"></textarea>
      <div class="row" style="margin-top: .5rem">
        <button id="recover" :disabled="busy || !recPhrase.trim()" @click="doRecover">找回并绑定新 passkey</button>
      </div>
    </details>
  </section>
</template>
