<script setup lang="ts">
import { computed, ref } from "vue";
import { renderSVG } from "uqr";
import { anyNameOf, guard, myInviteLink, setBlocked, setMyAvatar, setAddPolicy, setDisplayName, setReceipts, toast, ui } from "../session.js";
import { RANDOM_ID_RE } from "../../src/shared/ids.js";
import { Copy, EyeOff, FileDown, KeyRound, Link2, UserRound, X } from "@lucide/vue";
import { dismissBackupReminder, onboarding } from "../onboarding.js";
import RegisterInvites from "./RegisterInvites.vue";
import AvatarPicker from "./AvatarPicker.vue";
import LangSwitch from "./LangSwitch.vue";
import ExportDialog from "./ExportDialog.vue";
import { $t } from "../i18n/index.js";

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
    toast(ui.displayName ? $t("显示名已改成「{name}」，会加密发给你所在的群", { name: ui.displayName }) : $t("已去掉显示名，群里会显示你的 ID"));
  } finally {
    busy.value = false;
  }
});
const saveAvatar = async (picture: { bytes: Uint8Array; mime: string } | null) => {
  await setMyAvatar(picture);
  toast(picture ? $t("头像已更换，会加密发给你所在的群") : $t("已去掉头像，群里会显示自动生成的头像"));
};
const policy = computed(() => ui.me?.addPolicy ?? "ask");
const changePolicy = guard(async (e: Event) => {
  const v = (e.target as HTMLSelectElement).value as "ask" | "anyone";
  await setAddPolicy(v);
  toast(v === "ask" ? $t("以后别人拉你进群要先经过你同意") : $t("群主和管理员可以直接把你拉进群"));
});
const unblock = guard(async (u: string) => {
  await setBlocked(u, false);
  toast($t("已解除屏蔽 {name}", { name: anyNameOf(u) }));
});
const toggleReceipts = guard(async () => setReceipts(!ui.receipts));
/** The export dialog is open (all chats by default). */
const exporting = ref(false);
const copy = (text: string, done: string) => navigator.clipboard?.writeText(text).then(() => toast(done));
</script>

<template>
  <div class="overlay" @click.self="$emit('close')">
    <section id="profilePanel" class="dialog">
      <header class="row">
        <h3 class="grow row"><UserRound :size="18" />{{ $t('个人资料') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="$emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>

      <div v-if="onboarding.backup === 'unknown'" id="backupReminder" class="warn small">
        <div class="row head"><KeyRound :size="15" /><b class="grow">{{ $t('恢复密钥收好了吗') }}</b></div>
        <p>{{ $t('注册时抄下的 24 个词是找回账号的唯一办法，它没法再显示一次。只放在纸上，不要拍照，不要发给任何人或贴进聊天。找不到了的话，趁这台设备还能用，在「我的设备」里再添加一台设备。') }}</p>
        <button id="backupDismiss" class="small" @click="dismissBackupReminder">{{ $t('收好了，不再提醒') }}</button>
      </div>

      <div class="field">
        <div class="muted small">{{ $t('头像') }}</div>
        <AvatarPicker :id="ui.me?.name ?? ''" :name="ui.displayName || ui.me?.name || ''" :img="ui.avatar" editable prefix="avatar" :save="saveAvatar" />
        <p class="muted small row note"><EyeOff :size="14" />{{ $t('和显示名一样，只加密发给群成员。服务器存的是打不开的密文。') }}</p>
      </div>

      <div class="field">
        <div class="muted small">{{ $t('显示名') }}</div>
        <form class="row" @submit.prevent="save">
          <input id="displayNameInput" v-model="name" class="grow" :placeholder="$t('不填就显示你的 ID')" maxlength="40" autocomplete="off" />
          <button id="saveDisplayName" class="primary" :disabled="busy || name.trim() === ui.displayName">{{ $t('保存') }}</button>
        </form>
        <p class="muted small row note"><EyeOff :size="14" />{{ $t('只在群里通过端到端加密发给成员，服务器看不到。改名时群里会有提示。') }}</p>
      </div>

      <div class="field">
        <div class="muted small">{{ random ? $t('我的 ID（随机生成）') : $t('我的 ID（用户名）') }}</div>
        <div class="row">
          <code id="myId" class="grow">{{ ui.me?.name }}</code>
          <button class="small ico" :title="$t('复制 ID')" @click="copy(ui.me?.name ?? '', $t('ID 已复制'))"><Copy :size="14" /></button>
        </div>
        <p class="muted small">
          {{ $t('别人要把你加进群，需要这个 ID 或下面的邀请链接。') }}<template v-if="random">{{ $t('它是随机的，猜不出来，也不包含任何关于你的信息。') }}</template>
          <template v-else>{{ $t('这是你注册时起的用户名，别人可能猜到。') }}</template>
        </p>
      </div>

      <div class="field">
        <div class="muted small row"><Link2 :size="14" />{{ $t('邀请链接') }}</div>
        <div class="qr" v-html="qr"></div>
        <div class="row">
          <input id="inviteLink" class="grow small" :aria-label="$t('邀请链接')" :value="link" readonly @focus="($event.target as HTMLInputElement).select()" />
          <button class="small ico" :title="$t('复制链接')" @click="copy(link, $t('邀请链接已复制'))"><Copy :size="14" /></button>
        </div>
        <p class="muted small">{{ $t('发给群主或管理员：他们登录后打开这个链接，选一个群就能把你加进去。链接里只有你的 ID，没有显示名。') }}</p>
      </div>

      <div class="field">
        <div class="muted small">{{ $t('谁能把我拉进群') }}</div>
        <select id="addPolicy" :aria-label="$t('谁能把我拉进群')" :value="policy" @change="changePolicy">
          <option value="ask">{{ $t('需要我同意（推荐）') }}</option>
          <option value="anyone">{{ $t('群主和管理员可以直接拉我') }}</option>
        </select>
        <p class="muted small">{{ $t('选「需要我同意」时，别人邀请你会在群列表上方出现一条邀请，你点了加入才会进群，防止被陌生人随便拉进群。') }}</p>
      </div>

      <div class="field">
        <label class="row check">
          <input id="receiptsToggle" type="checkbox" :checked="ui.receipts" @change="toggleReceipts" />
          <span class="grow"><b>{{ $t('已读回执') }}</b></span>
        </label>
        <p class="muted small">{{ $t('打开时，你看过的消息会告诉群里的成员，你也能看到自己的消息有几人已读。回执和消息一样端到端加密，服务器不知道谁读了什么。关闭后这台设备不再发送，也不显示别人的已读。') }}</p>
      </div>

      <div v-if="ui.blocked.length" id="blockedList" class="field">
        <div class="muted small">{{ $t('已屏蔽的人') }}</div>
        <ul class="blocked">
          <li v-for="u in ui.blocked" :key="u" class="row" :data-user="u">
            <span class="grow">{{ anyNameOf(u) }}<span v-if="anyNameOf(u) !== u" class="muted small"> · {{ u }}</span></span>
            <button class="small unblock" @click="unblock(u)">{{ $t('解除屏蔽') }}</button>
          </li>
        </ul>
        <p class="muted small">{{ $t('他们的消息不会显示，也不能私聊你或邀请你进群。他们不会收到通知。') }}</p>
      </div>

      <div class="field">
        <div class="muted small">{{ $t('聊天记录') }}</div>
        <button id="exportAll" type="button" class="small row export" @click="exporting = true"><FileDown :size="15" />{{ $t('导出聊天记录') }}</button>
        <p class="muted small">{{ $t('在这台设备上解密后打包成 ZIP 保存，不经过服务器。只导出一个聊天的话，在那个聊天顶部点导出按钮。') }}</p>
      </div>

      <div class="field">
        <div class="muted small">{{ $t('界面语言') }}</div>
        <LangSwitch />
      </div>

      <RegisterInvites />
    </section>
    <ExportDialog v-if="exporting" @close="exporting = false" />
  </div>
</template>

<style scoped>
.dialog { max-width: 440px; }
.check { cursor: pointer; gap: .5rem; }
.note { gap: .35rem; align-items: flex-start; }
.note svg { margin-top: .2rem; flex: none; }
.warn { margin: .6rem 0 .5rem; }
.warn .head { gap: .35rem; }
.warn p { margin: .4rem 0; }
code { font-size: 15px; word-break: break-all; }
.ico { display: inline-grid; place-items: center; width: 36px; height: 36px; padding: 0; }
.blocked { list-style: none; margin: .3rem 0 0; padding: 0; }
.blocked li { gap: .5rem; padding: .3rem 0; }
.blocked code, .blocked span { word-break: break-all; }
.export { gap: .35rem; margin-top: .3rem; }
.qr { width: 176px; margin: .6rem auto; }
.qr :deep(svg) { width: 100%; height: auto; display: block; }
</style>
