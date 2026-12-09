<script setup lang="ts">
// The 24 words, shown once. Before going on, the user has to type a few of
// them back (from paper: the words are hidden while they are asked for), so
// "I wrote it down" is checked instead of just ticked.
import { nextTick, ref } from "vue";
import { guard, phraseDone, ui } from "../session.js";
import { markBackedUp, pickQuiz } from "../onboarding.js";
import { ArrowLeft, CameraOff, MessageSquareOff, PencilLine } from "@lucide/vue";

const step = ref<"show" | "quiz">("show");
const asked = ref<number[]>([]);
const answers = ref<string[]>([]);
const wrong = ref<number[]>([]);
const busy = ref(false);

async function toQuiz() {
  asked.value = pickQuiz(ui.phrase.length);
  answers.value = asked.value.map(() => "");
  wrong.value = [];
  step.value = "quiz";
  await nextTick();
  document.querySelector<HTMLInputElement>("#phraseQuiz input")?.focus();
}
function back() {
  // New positions next time, so looking once and typing from memory does not pass.
  step.value = "show";
  wrong.value = [];
}
const confirm = guard(async () => {
  wrong.value = asked.value.filter((pos, i) => answers.value[i].trim().toLowerCase() !== ui.phrase[pos]);
  if (wrong.value.length) return;
  busy.value = true;
  try {
    markBackedUp(ui.newId);
    await phraseDone();
  } finally {
    busy.value = false;
  }
});
</script>

<template>
  <section v-if="step === 'show'" id="phraseView" class="card">
    <h3>你的恢复密钥</h3>
    <p>请把这 24 个词按顺序<b>用笔抄在纸上</b>，放在安全的地方。<b>它只显示这一次</b>，服务器上没有副本。</p>
    <ul class="rules small">
      <li><PencilLine :size="15" /><span>只抄在纸上。下一步会抽查其中 3 个词。</span></li>
      <li><CameraOff :size="15" /><span>不要截图、拍照，不要存进备忘录、网盘或邮件。</span></li>
      <li><MessageSquareOff :size="15" /><span>不要发给任何人，也不要贴进任何聊天（包括 Veil 里的群）。没有人会向你要它。</span></li>
    </ul>
    <p class="muted small">换浏览器、清空数据或丢了 passkey 时，只有靠它才能找回你的身份。谁拿到它，谁就能冒充你。</p>
    <p v-if="ui.newId" class="small">你的 Veil ID：<code id="newId">{{ ui.newId }}</code>（以后在左下角的个人资料里随时能看到，找回账号时不需要它）</p>
    <ol id="phrase">
      <li v-for="(w, i) in ui.phrase" :key="i">{{ w }}</li>
    </ol>
    <p><button id="phraseDone" class="primary block" @click="toQuiz">我已经抄在纸上了，下一步</button></p>
  </section>

  <section v-else id="phraseQuiz" class="card">
    <h3>核对一下你抄的</h3>
    <p>看着你抄的那张纸，填出下面 3 个词。</p>
    <form @submit.prevent="confirm">
      <label v-for="(pos, i) in asked" :key="pos" class="ask" :class="{ bad: wrong.includes(pos) }">
        <span class="n">第 {{ pos + 1 }} 个词</span>
        <input
          v-model="answers[i]" :data-pos="pos" class="grow" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false"
          @input="wrong = wrong.filter((p) => p !== pos)"
        />
      </label>
      <p v-if="wrong.length" id="quizWrong" class="err small">
        第 {{ wrong.map((p) => p + 1).join("、") }} 个词不对。请对照纸上再看看；如果是抄错了，返回上一步重新核对一遍。
      </p>
      <button id="quizDone" class="primary block" :disabled="busy || answers.some((a) => !a.trim())">确认，进入 Veil</button>
    </form>
    <p><button id="quizBack" class="link ico-btn" type="button" @click="back"><ArrowLeft :size="15" />返回再看一遍恢复密钥</button></p>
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
.rules { list-style: none; margin: .8rem 0; padding: .65rem .8rem; display: flex; flex-direction: column; gap: .4rem; background: var(--raised); border: 1px solid var(--line); border-radius: 12px; }
.rules li { display: flex; gap: .55rem; align-items: flex-start; }
.rules svg { flex: none; margin-top: 2px; color: var(--accent); }
form { display: flex; flex-direction: column; gap: .6rem; margin: 1rem 0 .4rem; }
.ask { display: flex; align-items: center; gap: .7rem; }
.ask .n { width: 5.2em; flex: none; color: var(--muted); font-size: 14px; font-variant-numeric: tabular-nums; }
.ask input { min-height: 42px; font-family: var(--mono); }
.ask.bad input { border-color: var(--danger); }
form .err { margin: 0; }
form button { margin-top: .3rem; }
@media (max-width: 400px) { #phrase { grid-template-columns: repeat(2, 1fr); } }
</style>
