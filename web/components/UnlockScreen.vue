<script setup lang="ts">
import { ref } from "vue";
import { cancelLinking, guard, logout, requestDeviceApproval, ui, unlock } from "../session.js";
import { $t } from "../i18n/index.js";
import T from "../i18n/T.vue";
import NewDeviceCode from "./NewDeviceCode.vue";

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
      <h3>{{ $t('把这个浏览器添加为新设备') }}</h3>
      <p class="muted small">
        <T msg="你已登录为 {s1}，但这个浏览器还不是你的设备。添加之后，它会自动加入你所在的群；之前的聊天记录不会出现在这里（它们只加密给了当时在群里的设备，在你的旧设备上仍然能看到）。"><template #s1><b>{{ ui.me?.name }}</b></template></T>
      </p>
    </div>
    <div class="card">
      <h3>{{ $t('用已有设备确认') }}</h3>
      <template v-if="['waiting', 'compare', 'confirmed'].includes(ui.linking.status)">
        <p class="small"><T msg="下面的安全码{s1}，只需要和你已经登录的设备（比如电脑）上显示的核对："><template #s1><b>{{ $t('不用填到任何地方') }}</b></template></T></p>
        <NewDeviceCode code-id="requestCode" />
        <ol id="requestSteps" class="small steps">
          <li>{{ $t('在已登录的那台设备上打开 Veil。十几秒内会自动弹出「新设备请求加入」；没弹出的话，点左下角你名字右边的设备图标（上面有数字红点）。') }}</li>
          <li>{{ $t('看两边的安全码是不是一样。') }}</li>
          <li>{{ $t('一样就在两边都确认：这里点「一致」，那边点「安全码一致，添加」。这个页面会自动进入聊天，不用刷新。') }}</li>
        </ol>
        <p class="muted small">{{ $t('那台设备必须是注册时用的，或输入过恢复密钥的；否则请改用下面的「用恢复密钥」。') }}</p>
        <button class="link" @click="cancelLinking">{{ $t('取消') }}</button>
      </template>
      <template v-else>
        <p v-if="ui.linking.status === 'denied'" class="err small">{{ $t('请求被拒绝了。') }}</p>
        <p v-else-if="ui.linking.status === 'expired'" class="err small">{{ $t('请求已过期，请重试。') }}</p>
        <p v-else-if="ui.linking.status === 'mismatch'" class="err small">{{ $t('已取消：两边的安全码不一样，可能有人在中间做了手脚。可以重新请求；再不一样，请改用恢复密钥。') }}</p>
        <p v-if="ui.me?.sso?.linked" class="muted small">{{ $t('适合手边没有恢复密钥的情况。需要一台输入过恢复密钥的设备在线。') }}</p>
        <p v-else class="muted small">{{ $t('适合你的 passkey 已经同步到这台设备，但手边没有恢复密钥的情况。需要一台输入过恢复密钥的设备在线。') }}</p>
        <button id="requestApproval" @click="ask">{{ $t('请求确认') }}</button>
      </template>
    </div>
    <div class="card">
      <h3>{{ $t('用恢复密钥') }}</h3>
      <p class="muted small">{{ $t('输入 24 个词的恢复密钥。它只在本地使用，不会发给服务器。') }}</p>
      <textarea id="unlockPhrase" v-model="phrase" rows="3" :placeholder="$t('24 个词，用空格隔开')"></textarea>
      <div class="row" style="margin-top: .5rem">
        <button id="unlock" class="primary" @click="go">{{ $t('恢复') }}</button>
        <span class="grow"></span>
        <button class="link" @click="out">{{ $t('退出登录') }}</button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.steps { margin: .2rem 0 .6rem; padding-left: 1.3rem; }
.steps li { margin: .25rem 0; }
</style>
