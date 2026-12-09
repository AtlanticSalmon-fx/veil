<script setup lang="ts">
import { computed, ref } from "vue";
import { renderSVG } from "uqr";
import { guard, myInviteLink, setDisplayName, toast, ui } from "../session.js";
import { RANDOM_ID_RE } from "../../src/shared/ids.js";
import { Copy, EyeOff, Link2, UserRound } from "@lucide/vue";
import RegisterInvites from "./RegisterInvites.vue";

defineEmits<{ close: [] }>();

const name = ref(ui.displayName);
const busy = ref(false);
const link = computed(() => myInviteLink());
const qr = computed(() => renderSVG(link.value, { border: 2 }));
const random = computed(() => RANDOM_ID_RE.test(ui.me?.name ?? ""));

const save = guard(async () => {
  busy.value = true;
  try {
    await setDisplayName(name.value);
    name.value = ui.displayName;
    toast(ui.displayName ? `显示名已改成「${ui.displayName}」，会加密发给你所在的群` : "已去掉显示名，群里会显示你的 ID");
  } finally {
    busy.value = false;
  }
});
const copy = (text: string, what: string) => navigator.clipboard?.writeText(text).then(() => toast(`${what}已复制`));
</script>

<template>
  <div class="overlay" @click.self="$emit('close')">
    <section id="profilePanel" class="card dialog">
      <header class="row">
        <h3 class="grow row"><UserRound :size="18" />个人资料</h3>
        <button class="link" @click="$emit('close')">关闭</button>
      </header>

      <div class="field">
        <div class="muted small">显示名</div>
        <form class="row" @submit.prevent="save">
          <input id="displayNameInput" v-model="name" class="grow" placeholder="不填就显示你的 ID" maxlength="40" autocomplete="off" />
          <button id="saveDisplayName" class="primary" :disabled="busy || name.trim() === ui.displayName">保存</button>
        </form>
        <p class="muted small row note"><EyeOff :size="14" />只在群里通过端到端加密发给成员，服务器看不到。改名时群里会有提示。</p>
      </div>

      <div class="field">
        <div class="muted small">我的 ID{{ random ? "（随机生成）" : "（用户名）" }}</div>
        <div class="row">
          <code id="myId" class="grow">{{ ui.me?.name }}</code>
          <button class="small ico" title="复制 ID" @click="copy(ui.me?.name ?? '', 'ID')"><Copy :size="14" /></button>
        </div>
        <p class="muted small">
          别人要把你加进群，需要这个 ID 或下面的邀请链接。<template v-if="random">它是随机的，猜不出来，也不包含任何关于你的信息。</template>
          <template v-else>这是你注册时起的用户名，别人可能猜到。</template>
        </p>
      </div>

      <div class="field">
        <div class="muted small row"><Link2 :size="14" />邀请链接</div>
        <div class="qr" v-html="qr"></div>
        <div class="row">
          <input id="inviteLink" class="grow small" :value="link" readonly @focus="($event.target as HTMLInputElement).select()" />
          <button class="small ico" title="复制链接" @click="copy(link, '邀请链接')"><Copy :size="14" /></button>
        </div>
        <p class="muted small">发给群主或管理员：他们登录后打开这个链接，选一个群就能把你加进去。链接里只有你的 ID，没有显示名。</p>
      </div>

      <RegisterInvites />
    </section>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, .35); display: flex; align-items: center; justify-content: center; z-index: 20; padding: 1rem; }
.dialog { width: 100%; max-width: 440px; max-height: 90vh; overflow-y: auto; margin: 0; display: flex; flex-direction: column; gap: .6rem; }
.dialog h3 { margin: 0; gap: .4rem; }
.field { border-top: 1px solid var(--line); padding-top: .6rem; }
.field p { margin: .35rem 0 0; }
.note { gap: .35rem; align-items: flex-start; }
.note svg { margin-top: .2rem; flex: none; }
code { font-size: 15px; word-break: break-all; }
.ico { display: inline-flex; align-items: center; padding: .35rem .5rem; }
.qr { width: 160px; margin: .4rem auto; background: #fff; }
.qr :deep(svg) { width: 100%; height: auto; display: block; }
</style>
