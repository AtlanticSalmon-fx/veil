<script setup lang="ts">
import { computed, ref } from "vue";
import { renderSVG } from "uqr";
import { guard, myInviteLink, setAddPolicy, setDisplayName, toast, ui } from "../session.js";
import { RANDOM_ID_RE } from "../../src/shared/ids.js";
import { Check, Copy, EyeOff, KeyRound, Link2, UserRound, X } from "@lucide/vue";
import { checkBackup, dismissBackupReminder, onboarding } from "../onboarding.js";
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
const policy = computed(() => ui.me?.addPolicy ?? "ask");
const changePolicy = guard(async (e: Event) => {
  const v = (e.target as HTMLSelectElement).value as "ask" | "anyone";
  await setAddPolicy(v);
  toast(v === "ask" ? "以后别人拉你进群要先经过你同意" : "群主和管理员可以直接把你拉进群");
});
// Recovery key: remind whoever has not checked their paper copy on this device.
const checking = ref(false);
const words = ref("");
const checkBusy = ref(false);
const checkErr = ref("");
async function check() {
  checkBusy.value = true;
  checkErr.value = "";
  try {
    await checkBackup(words.value, ui.me?.identityKey ?? "");
    words.value = "";
    checking.value = false;
    toast("核对通过：你抄的恢复密钥是对的");
  } catch (e) {
    checkErr.value = e instanceof Error ? e.message : String(e);
  } finally {
    checkBusy.value = false;
  }
}
const copy = (text: string, what: string) => navigator.clipboard?.writeText(text).then(() => toast(`${what}已复制`));
</script>

<template>
  <div class="overlay" @click.self="$emit('close')">
    <section id="profilePanel" class="dialog">
      <header class="row">
        <h3 class="grow row"><UserRound :size="18" />个人资料</h3>
        <button class="icon-btn" title="关闭" @click="$emit('close')"><X /><span class="sr-only">关闭</span></button>
      </header>

      <div v-if="onboarding.backup === 'unknown'" id="backupReminder" class="warn small">
        <div class="row head"><KeyRound :size="15" /><b class="grow">还没确认恢复密钥的备份</b></div>
        <p>注册时显示的 24 个词是找回账号的唯一办法。它只该抄在纸上：不要拍照、不要存在手机或网盘里，也不要发给任何人或贴进聊天。</p>
        <template v-if="!checking">
          <div class="row buttons">
            <button id="backupCheck" class="small primary" @click="checking = true">对照纸上核对一遍</button>
            <button id="backupDismiss" class="small link" @click="dismissBackupReminder">我确定收好了，不再提醒</button>
          </div>
          <p class="muted">找不到那张纸了？恢复密钥没法再显示一次。趁这台设备还能用，在「我的设备」里再添加一台设备，这样丢了一台还有另一台。</p>
        </template>
        <form v-else @submit.prevent="check">
          <textarea id="backupWords" v-model="words" rows="3" placeholder="照着纸上输入 24 个词，用空格隔开" autocomplete="off" autocapitalize="none" spellcheck="false"></textarea>
          <p class="muted">只在这台设备上比对，不会发送，也不会保存。</p>
          <p v-if="checkErr" id="backupErr" class="err">{{ checkErr }}</p>
          <div class="row buttons">
            <button id="backupVerify" class="small primary" :disabled="checkBusy || !words.trim()">核对</button>
            <button type="button" class="small" @click="(checking = false), (words = ''), (checkErr = '')">取消</button>
          </div>
        </form>
      </div>
      <div v-else-if="onboarding.backup === 'ok'" id="backupOk" class="muted small row note"><Check :size="14" />恢复密钥已核对过。那张纸请收好，不要拍照，不要发给任何人。</div>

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

      <div class="field">
        <div class="muted small">谁能把我拉进群</div>
        <select id="addPolicy" :value="policy" @change="changePolicy">
          <option value="ask">需要我同意（推荐）</option>
          <option value="anyone">群主和管理员可以直接拉我</option>
        </select>
        <p class="muted small">选「需要我同意」时，别人邀请你会在群列表上方出现一条邀请，你点了加入才会进群，防止被陌生人随便拉进群。</p>
      </div>

      <RegisterInvites />
    </section>
  </div>
</template>

<style scoped>
.dialog { max-width: 440px; }
.note { gap: .35rem; align-items: flex-start; }
.note svg { margin-top: .2rem; flex: none; }
.warn { margin: .6rem 0 .5rem; }
.warn .head { gap: .35rem; }
.warn p { margin: .4rem 0; }
.warn .buttons { flex-wrap: wrap; gap: .4rem; }
.warn textarea { width: 100%; margin-top: .4rem; font-family: var(--mono); }
#backupOk { margin: .5rem 0 .4rem; }
code { font-size: 15px; word-break: break-all; }
.ico { display: inline-grid; place-items: center; width: 36px; height: 36px; padding: 0; }
.qr { width: 176px; margin: .6rem auto; }
.qr :deep(svg) { width: 100%; height: auto; display: block; }
</style>
