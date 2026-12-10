<script setup lang="ts">
// The 24 words, shown once, with the rules for keeping them: on paper only.
import { ref } from "vue";
import { guard, phraseDone, ui } from "../session.js";
import { markBackedUp } from "../onboarding.js";
import { CameraOff, MessageSquareOff, PencilLine } from "@lucide/vue";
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
    <p><T msg="请把这 24 个词按顺序{s1}，放在安全的地方。{s2}，服务器上没有副本。"><template #s1><b>{{ $t('用笔抄在纸上') }}</b></template><template #s2><b>{{ $t('它只显示这一次') }}</b></template></T></p>
    <ul class="rules small">
      <li><PencilLine :size="15" /><span>{{ $t('只抄在纸上。') }}</span></li>
      <li><CameraOff :size="15" /><span>{{ $t('不要截图、拍照，不要存进备忘录、网盘或邮件。') }}</span></li>
      <li><MessageSquareOff :size="15" /><span>{{ $t('不要发给任何人，也不要贴进任何聊天（包括 Veil 里的群）。没有人会向你要它。') }}</span></li>
    </ul>
    <p class="muted small">{{ $t('换浏览器、清空数据或丢了 passkey 时，只有靠它才能找回你的身份。谁拿到它，谁就能冒充你。') }}</p>
    <p v-if="ui.newId" class="small"><T msg="你的 Veil ID：{s1}（以后在左下角的个人资料里随时能看到，找回账号时不需要它）"><template #s1><code id="newId">{{ ui.newId }}</code></template></T></p>
    <ol id="phrase">
      <li v-for="(w, i) in ui.phrase" :key="i">{{ w }}</li>
    </ol>
    <label class="row check"><input id="phraseSaved" v-model="saved" type="checkbox" /> {{ $t('我已经抄在纸上了') }}</label>
    <p><button id="phraseDone" class="primary block" :disabled="!saved" @click="done">{{ $t('继续') }}</button></p>
  </section>
</template>

<style scoped>
#phrase {
  display: grid; grid-template-columns: repeat(3, 1fr); gap: .4rem; padding: 0; margin: 1rem 0;
  list-style: none; font-family: var(--mono); font-size: 14px; counter-reset: w;
  /* Nudge towards pen and paper: the words cannot be selected and copied. */
  user-select: none; -webkit-user-select: none;
}
#phrase li { display: flex; gap: .5rem; align-items: baseline; background: var(--raised); border: 1px solid var(--line); border-radius: 10px; padding: .35rem .6rem; min-width: 0; }
#phrase li::before { counter-increment: w; content: counter(w); color: var(--faint); font-size: 11px; min-width: 1.2em; text-align: right; }
@media (max-width: 720px), (pointer: coarse) { #phrase li::before { font-size: 12px; } }
.rules { list-style: none; margin: .8rem 0; padding: .65rem .8rem; display: flex; flex-direction: column; gap: .4rem; background: var(--raised); border: 1px solid var(--line); border-radius: 12px; }
.rules li { display: flex; gap: .55rem; align-items: flex-start; }
.rules svg { flex: none; margin-top: 2px; color: var(--accent); }
label.check { cursor: pointer; margin: 1rem 0 .2rem; }
@media (max-width: 400px) { #phrase { grid-template-columns: repeat(2, 1fr); } }
</style>
