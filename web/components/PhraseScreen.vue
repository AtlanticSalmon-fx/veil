<script setup lang="ts">
// The 24 words, shown once, with the rules for keeping them: on paper only.
import { ref } from "vue";
import { guard, phraseDone, ui } from "../session.js";
import { markBackedUp } from "../onboarding.js";
import { CameraOff, ChevronRight, MessageSquareOff, PencilLine } from "@lucide/vue";
import { $t } from "../i18n/index.js";
import T from "../i18n/T.vue";

const saved = ref(false);
const done = guard(async () => {
  markBackedUp(ui.newId);
  await phraseDone();
});
</script>

<template>
  <section id="phraseView" class="card">
    <h3>{{ $t('你的恢复密钥') }}</h3>
    <p class="lead"><T msg="请把这 24 个词按顺序{s1}，放在安全的地方。{s2}，服务器上没有副本。"><template #s1><b>{{ $t('用笔抄在纸上') }}</b></template><template #s2><b>{{ $t('它只显示这一次') }}</b></template></T></p>
    <ol id="phrase">
      <li v-for="(w, i) in ui.phrase" :key="i">{{ w }}</li>
    </ol>
    <!-- The rules, short enough that "continue" stays on a phone's first screen (M14). -->
    <ul class="rules small">
      <li><PencilLine :size="15" /><span>{{ $t('只抄在纸上。') }}</span></li>
      <li><CameraOff :size="15" /><span>{{ $t('不要截图、拍照，不要存进备忘录、网盘或邮件。') }}</span></li>
      <li><MessageSquareOff :size="15" /><span>{{ $t('不要发给任何人，也不要贴进任何聊天（包括 Veil 里的群）。没有人会向你要它。') }}</span></li>
    </ul>
    <details class="why small">
      <summary class="muted"><ChevronRight class="chev" :size="14" />{{ $t('为什么这么重要') }}</summary>
      <p class="muted">{{ $t('换浏览器、清空数据或丢了 passkey 时，只有靠它才能找回你的身份。谁拿到它，谁就能冒充你。') }}</p>
      <p v-if="ui.newId"><T msg="你的 Veil ID：{s1}（以后在左下角的个人资料里随时能看到，找回账号时不需要它）"><template #s1><code id="newId">{{ ui.newId }}</code></template></T></p>
    </details>
    <label class="row check"><input id="phraseSaved" v-model="saved" type="checkbox" /> {{ $t('我已经抄在纸上了') }}</label>
    <p class="go"><button id="phraseDone" class="primary block" :disabled="!saved" @click="done">{{ $t('继续') }}</button></p>
  </section>
</template>

<style scoped>
h3 { margin-bottom: .4rem; }
.lead { margin: 0; }
#phrase {
  display: grid; grid-template-columns: repeat(3, 1fr); gap: .35rem; padding: 0; margin: .8rem 0;
  list-style: none; font-family: var(--mono); font-size: 14px; counter-reset: w;
  /* Nudge towards pen and paper: the words cannot be selected and copied. */
  user-select: none; -webkit-user-select: none;
}
#phrase li { display: flex; gap: .4rem; align-items: baseline; background: var(--raised); border: 1px solid var(--line); border-radius: 10px; padding: .3rem .5rem; min-width: 0; }
#phrase li::before { counter-increment: w; content: counter(w); color: var(--faint); font-size: 11px; min-width: 1.2em; text-align: right; }
@media (max-width: 720px), (pointer: coarse) { #phrase li::before { font-size: 12px; } }
.rules { list-style: none; margin: 0; padding: .55rem .75rem; display: flex; flex-direction: column; gap: .25rem; background: var(--raised); border: 1px solid var(--line); border-radius: 12px; }
.rules li { display: flex; gap: .55rem; align-items: flex-start; }
.rules svg { flex: none; margin-top: 2px; color: var(--accent); }
.why { margin: .6rem 0 0; }
.why > summary { list-style: none; display: inline-flex; align-items: center; gap: .3rem; cursor: pointer; }
.why > summary::-webkit-details-marker { display: none; }
.why .chev { transition: transform .15s; }
.why[open] .chev { transform: rotate(90deg); }
.why p { margin: .4rem 0 0; }
label.check { cursor: pointer; margin: .8rem 0 .2rem; }
.go { margin: .6rem 0 0; }
/* Narrow phones: three columns still, a little tighter, so all 24 words take eight rows. */
@media (max-width: 400px) {
  #phrase { font-size: 13px; gap: .3rem; }
  #phrase li { padding: .28rem .4rem; gap: .3rem; }
}
</style>
