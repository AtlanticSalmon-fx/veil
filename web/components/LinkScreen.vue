<script setup lang="ts">
import { ref } from "vue";
import { finishLink, guard, ui } from "../session.js";
import { CircleCheck } from "@lucide/vue";

const busy = ref(false);
const finish = (withPasskey: boolean) =>
  guard(async () => {
    busy.value = true;
    try {
      await finishLink(withPasskey);
    } finally {
      busy.value = false;
    }
  })();
const restart = () => (location.href = location.pathname);
</script>

<template>
  <section id="linkView" class="card">
    <h3>把这个浏览器添加为新设备</h3>
    <template v-if="ui.linking.status === 'claiming' || ui.linking.status === ''">
      <p class="muted">正在连接…</p>
    </template>
    <template v-else-if="ui.linking.status === 'waiting'">
      <p>请在你的另一台设备上确认。那边显示的安全码应该和这里一样：</p>
      <div id="linkCode" class="code">{{ ui.linking.code }}</div>
      <p class="muted small">账号：<b>{{ ui.linking.user }}</b>。确认之后，这台设备会自动加入你所在的群。之前的聊天记录不会出现在这里：它们只加密给了当时在群里的设备。</p>
    </template>
    <template v-else-if="ui.linking.status === 'passkey'">
      <p class="ok"><CircleCheck />已添加。</p>
      <p class="muted small">建议给这台设备创建一个 passkey（指纹、面容或 PIN），以后可以直接登录。不建的话，登录状态过期（30 天）后需要再扫一次码。</p>
      <div class="row">
        <button id="linkPasskey" class="primary" :disabled="busy" @click="finish(true)">创建 passkey</button>
        <button id="linkSkip" class="link" :disabled="busy" @click="finish(false)">以后再说</button>
      </div>
    </template>
    <template v-else-if="ui.linking.status === 'denied'">
      <p class="err">另一台设备拒绝了这个请求。</p>
      <button @click="restart">返回</button>
    </template>
    <template v-else-if="ui.linking.status === 'expired' || ui.linking.status === 'error'">
      <p class="err">链接无效或已过期。请在已有设备的点左上角的设备图标，再点「添加新设备」，重新生成二维码。</p>
      <button @click="restart">返回</button>
    </template>
  </section>
</template>

<style scoped>
.ok { display: flex; align-items: center; gap: .4rem; color: #1e8e3e; font-weight: 600; }
.code { font: 600 34px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: .08em; margin: .5rem 0; }
</style>
