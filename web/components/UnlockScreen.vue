<script setup lang="ts">
import { ref } from "vue";
import { cancelLinking, guard, logout, requestDeviceApproval, ui, unlock } from "../session.js";

const phrase = ref("");
const go = guard(async () => {
  await unlock(phrase.value);
  phrase.value = "";
});
const ask = guard(requestDeviceApproval);
const out = guard(logout);
</script>

<template>
  <section id="unlockView">
    <div class="card">
      <h3>把这个浏览器添加为新设备</h3>
      <p class="muted small">
        你已登录为 <b>{{ ui.me?.name }}</b>，但这个浏览器还不是你的设备。添加之后，它会自动加入你所在的群；
        之前的聊天记录不会出现在这里（它们只加密给了当时在群里的设备，在你的旧设备上仍然能看到）。
      </p>
    </div>
    <div class="card">
      <h3>用已有设备确认</h3>
      <template v-if="ui.linking.status === 'waiting'">
        <p class="small">请在你已有的设备上打开「设备」，确认那边显示的安全码和这里一样：</p>
        <div id="requestCode" class="code">{{ ui.linking.code }}</div>
        <button class="link" @click="cancelLinking">取消</button>
      </template>
      <template v-else>
        <p v-if="ui.linking.status === 'denied'" class="err small">请求被拒绝了。</p>
        <p v-else-if="ui.linking.status === 'expired'" class="err small">请求已过期，请重试。</p>
        <p class="muted small">适合你的 passkey 已经同步到这台设备，但手边没有恢复密钥的情况。需要一台输入过恢复密钥的设备在线。</p>
        <button id="requestApproval" @click="ask">请求确认</button>
      </template>
    </div>
    <div class="card">
      <h3>用恢复密钥</h3>
      <p class="muted small">输入 24 个词的恢复密钥。它只在本地使用，不会发给服务器。</p>
      <textarea id="unlockPhrase" v-model="phrase" rows="3" placeholder="24 个词，用空格隔开"></textarea>
      <div class="row" style="margin-top: .5rem">
        <button id="unlock" class="primary" @click="go">恢复</button>
        <span class="grow"></span>
        <button class="link" @click="out">退出登录</button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.code { font: 600 30px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: .08em; margin: .4rem 0; }
</style>
