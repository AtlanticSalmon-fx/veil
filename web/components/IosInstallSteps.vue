<script setup lang="ts">
// How to add Veil to the home screen on an iPhone or iPad, with the icons
// the user will see in Safari. iOS has no install prompt a page can trigger,
// so these steps are all we can offer. Used wherever installing comes up.
import { notifyUi } from "../notify.js";
import { Bell, Compass, Share, SquarePlus } from "@lucide/vue";
import { $t } from "../i18n/index.js";
import T from "../i18n/T.vue";

/** Say what to do after installing (turn notifications on). */
defineProps<{ thenNotify?: boolean }>();
</script>

<template>
  <ol class="ios-steps">
    <li v-if="!notifyUi.iosSafari">
      <span class="tile"><Compass :size="18" /></span>
      <span><T msg="先用 {s1} 打开这个页面"><template #s1><b>Safari</b></template></T><span class="muted">{{ $t('（别的浏览器和应用内页面可能没有下面的选项）') }}</span></span>
    </li>
    <li>
      <span class="tile"><Share :size="18" /></span>
      <span><T msg="点 Safari 工具栏上的{s1}按钮"><template #s1><b>{{ $t('分享') }}</b></template></T><span class="muted">{{ $t('（没看到就先点「···」）') }}</span></span>
    </li>
    <li>
      <span class="tile"><SquarePlus :size="18" /></span>
      <span><T msg="往下滑，选{s1}，再点「添加」"><template #s1><b>{{ $t('「添加到主屏幕」') }}</b></template></T><span class="muted">{{ $t('（iOS 26 里在「查看更多」中；“网页 App”开关保持打开）') }}</span></span>
    </li>
    <li v-if="thenNotify">
      <span class="tile"><Bell :size="18" /></span>
      <span><T msg="从主屏幕打开 {s1}，回到这里点「打开」通知"><template #s1><b>Veil</b></template></T></span>
    </li>
  </ol>
</template>

<style scoped>
.ios-steps { list-style: none; margin: .6rem 0 0; padding: 0; display: flex; flex-direction: column; gap: .5rem; counter-reset: step; font-size: 14px; line-height: 1.45; }
.ios-steps li { display: flex; align-items: center; gap: .65rem; counter-increment: step; }
.tile { position: relative; flex: none; width: 38px; height: 38px; border-radius: 11px; background: var(--raised); border: 1px solid var(--line); color: var(--accent); display: grid; place-items: center; box-shadow: var(--shadow-1); }
.tile::after {
  content: counter(step); position: absolute; top: -6px; left: -6px; width: 16px; height: 16px; border-radius: 50%;
  background: var(--fill); color: var(--on-accent); font-size: 10.5px; font-weight: 600; line-height: 16px; text-align: center;
}
.muted { font-size: 12.5px; }
</style>
