<script setup lang="ts">
import { ref } from "vue";
import { finishLink, guard, ui } from "../session.js";
import { CircleCheck } from "@lucide/vue";
import { $t } from "../i18n/index.js";
import T from "../i18n/T.vue";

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
    <h3>{{ $t('把这个浏览器添加为新设备') }}</h3>
    <template v-if="ui.linking.status === 'claiming' || ui.linking.status === ''">
      <p class="muted">{{ $t('正在连接…') }}</p>
    </template>
    <template v-else-if="ui.linking.status === 'waiting'">
      <p>{{ $t('请回到刚才生成二维码的那台设备上确认。下面的安全码不用填，那边「我的设备」窗口里显示的应该和这里一样，一样就点「安全码一致，添加」：') }}</p>
      <div id="linkCode" class="code">{{ ui.linking.code }}</div>
      <p class="muted small"><T msg="账号：{s1}。确认之后，这台设备会自动加入你所在的群。之前的聊天记录不会出现在这里：它们只加密给了当时在群里的设备。"><template #s1><b>{{ ui.linking.user }}</b></template></T></p>
    </template>
    <template v-else-if="ui.linking.status === 'passkey'">
      <p class="ok"><CircleCheck />{{ $t('已添加。') }}</p>
      <p class="muted small">{{ $t('建议给这台设备创建一个 passkey（指纹、面容或 PIN），以后可以直接登录。不建的话，登录状态过期（30 天）后需要再扫一次码。') }}</p>
      <div class="row">
        <button id="linkPasskey" class="primary" :disabled="busy" @click="finish(true)">{{ $t('创建 passkey') }}</button>
        <button id="linkSkip" class="link" :disabled="busy" @click="finish(false)">{{ $t('以后再说') }}</button>
      </div>
    </template>
    <template v-else-if="ui.linking.status === 'denied'">
      <p class="err">{{ $t('另一台设备拒绝了这个请求。') }}</p>
      <button @click="restart">{{ $t('返回') }}</button>
    </template>
    <template v-else-if="ui.linking.status === 'expired' || ui.linking.status === 'error'">
      <p class="err">{{ $t('链接无效或已过期。请在已有设备上点左下角的设备图标，再点「添加新设备」，重新生成二维码。') }}</p>
      <button @click="restart">{{ $t('返回') }}</button>
    </template>
  </section>
</template>

<style scoped>
.ok { display: flex; align-items: center; gap: .4rem; color: var(--ok); font-weight: 600; }
.code { font-size: 34px; line-height: 1.3; margin: .5rem 0; }
</style>
