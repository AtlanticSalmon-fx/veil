<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { renderSVG } from "uqr";
import { anyNameOf, guard, keyAlertOf, safetyWith, setVerified, toast, trustOf, ui } from "../session.js";
import { parseSafetyLink, safetyGroups, sameDigits } from "../../src/shared/safety.js";
import { Camera, CircleCheck, CircleX, ScanLine, ShieldAlert, ShieldCheck, X } from "@lucide/vue";
import { $t } from "../i18n/index.js";
import T from "../i18n/T.vue";

const props = defineProps<{ user: string; scanned?: string }>();
const emit = defineEmits<{ close: [] }>();

const name = computed(() => anyNameOf(props.user));
const safety = ref<{ digits: string; link: string } | null>(null);
const failed = ref("");
const qr = computed(() => (safety.value ? renderSVG(safety.value.link, { border: 2 }) : ""));
const groups = computed(() => (safety.value ? safetyGroups(safety.value.digits) : []));
const trust = computed(() => trustOf(props.user));
const alert = computed(() => keyAlertOf(props.user));
/** Result of the last scan (or opened link): match / mismatch / someone else's code. */
const result = ref<"" | "match" | "mismatch" | "other">("");
const busy = ref(false);

// ---- camera ----
const scanning = ref(false);
const video = ref<HTMLVideoElement>();
let stop: (() => void) | undefined;

/** Digits came from a link, not from this dialog's camera: show the result, but let the person decide. */
const fromLink = ref(false);

/**
 * Compare with our digits. Only a code scanned with this dialog's camera
 * marks the person verified by itself: a #verify= link can come from anyone
 * (an email, a group message), and whoever swapped the key can work out the
 * digits that match the swapped key.
 */
function check(digits: string, auto: boolean) {
  if (!safety.value) return;
  fromLink.value = !auto;
  if (sameDigits(digits, safety.value.digits)) {
    result.value = "match";
    if (auto && trust.value === "unverified") {
      setVerified(props.user, true).then(() => toast($t("安全码一致，已把 {name} 标记为已验证", { name: name.value })), (e) => (failed.value = String(e?.message ?? e)));
    }
  } else result.value = "mismatch";
}

function onCode(text: string) {
  const v = parseSafetyLink(text);
  if (!v) return; // some other QR code in view: keep looking
  stopScan();
  if (!v.users.includes(props.user) || !v.users.includes(ui.me?.name ?? "")) result.value = "other";
  else check(v.digits, true);
}

const scan = guard(async () => {
  result.value = "";
  scanning.value = true;
  await new Promise((r) => requestAnimationFrame(r));
  try {
    stop = await (await import("../qrscan.js")).startScan(video.value!, onCode);
  } catch (e) {
    scanning.value = false;
    throw e;
  }
});
function stopScan() {
  stop?.();
  stop = undefined;
  scanning.value = false;
}
onBeforeUnmount(stopScan);

onMounted(async () => {
  try {
    safety.value = await safetyWith(props.user);
    if (!safety.value) failed.value = $t("找不到这个人的身份密钥");
    else if (props.scanned) check(props.scanned, false);
  } catch (e) {
    failed.value = e instanceof Error ? e.message : String(e);
  }
});

const toggle = guard(async () => {
  busy.value = true;
  try {
    const on = trust.value !== "verified";
    await setVerified(props.user, on);
    toast(on ? $t("已把 {name} 标记为已验证", { name: name.value }) : $t("已取消对 {name} 的验证标记", { name: name.value }));
  } finally {
    busy.value = false;
  }
});
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <section id="safetyDialog" class="dialog" :data-user="user">
      <header class="row">
        <h3 class="grow row"><ShieldCheck :size="18" />{{ $t('核对安全码') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>

      <p class="who">
        <T msg="你和 {s1}"><template #s1><b>{{ name }}</b><span v-if="name !== user" class="muted mono">{{ $t('（{id}）', { id: user }) }}</span></template></T>
        <span id="trustBadge" class="trust" :class="trust">
          <template v-if="trust === 'verified'"><ShieldCheck :size="13" />{{ $t('已验证') }}</template>
          <template v-else-if="trust === 'changed'"><ShieldAlert :size="13" />{{ $t('密钥异常') }}</template>
          <template v-else>{{ $t('未验证') }}</template>
        </span>
      </p>

      <div v-if="alert" id="keyAlert" class="alert">
        <ShieldAlert :size="16" />
        <span>
          <b>{{ $t('{name} 的身份密钥出现了另一个版本。', { name }) }}</b>
          {{ $t('Veil 账号的身份密钥不会改变（换设备、找回账号都一样），所以这很可能是服务器想冒充 TA。这台设备继续使用之前记下的密钥，不会接受新的。请通过别的渠道联系 TA，并核对下面的安全码。') }}
        </span>
      </div>

      <p v-if="failed" class="err small">{{ failed }}</p>
      <template v-else-if="safety">
        <p class="muted small">
          {{ $t('当面或通过可靠的渠道（比如视频通话）和 TA 对比这串数字，或者用一台设备扫另一台的二维码。一致，说明你们用的都是对方真正的身份密钥，服务器没有从中替换。数字不是秘密，可以公开对比。') }}
        </p>
        <div class="code-row">
          <div id="safetyNumber" class="digits" :aria-label="$t('安全码 {digits}', { digits: groups.join(' ') })">
            <span v-for="(g, i) in groups" :key="i">{{ g }}</span>
          </div>
          <div v-if="!scanning" class="qr" v-html="qr"></div>
          <div v-else class="cam">
            <video ref="video" playsinline muted></video>
            <ScanLine class="aim" :size="120" :stroke-width="1" />
          </div>
        </div>

        <p v-if="result === 'match'" id="scanResult" class="result ok"><CircleCheck :size="16" />{{ $t('安全码一致') }}</p>
        <p v-if="result === 'match' && fromLink && trust === 'unverified'" id="linkHint" class="muted small">
          {{ $t('这个安全码来自打开的链接。只有当它是你当面从 {name} 的屏幕上扫到的，才点「标记为已验证」；别人发给你的链接不算。', { name }) }}
        </p>
        <p v-else-if="result === 'mismatch'" id="scanResult" class="result bad">
          <CircleX :size="16" /><span>{{ $t('安全码不一致：你们看到的身份密钥不同，可能有人在中间替换。先别在这个群里说敏感内容，并通过别的渠道联系 TA。') }}</span>
        </p>
        <p v-else-if="result === 'other'" id="scanResult" class="result bad"><CircleX :size="16" /><span>{{ $t('这是别人之间的安全码，不是你和 {name} 的。', { name }) }}</span></p>

        <div class="row actions">
          <button v-if="!scanning" id="scanSafety" @click="scan"><Camera :size="15" />{{ $t('扫对方的二维码') }}</button>
          <button v-else @click="stopScan">{{ $t('停止扫码') }}</button>
          <span class="grow"></span>
          <button id="toggleVerified" :class="{ primary: trust === 'unverified' }" :disabled="busy || trust === 'changed'" @click="toggle">
            {{ trust === "verified" ? $t('取消已验证') : $t('标记为已验证') }}
          </button>
        </div>
        <p class="muted small foot">
          {{ $t('「已验证」只记在你自己的设备上（新设备同步聊天记录时会一起带过去），服务器和群成员都不知道。') }}
        </p>
      </template>
      <p v-else class="muted small">{{ $t('计算中…') }}</p>
    </section>
  </div>
</template>

<style scoped>
.dialog { max-width: 460px; }
.dialog p { margin: .4rem 0; }
.who { display: flex; flex-wrap: wrap; align-items: center; gap: .3rem; }
.mono { font-family: var(--mono); font-size: 12px; }
.trust { display: inline-flex; align-items: center; gap: .2rem; font-size: 12px; padding: .1rem .5rem; border-radius: 999px; background: var(--side-hover); color: var(--muted); margin-left: auto; }
.trust.verified { color: var(--ok); }
.trust.changed { color: var(--danger); background: var(--danger-soft); }
.alert { display: flex; gap: .5rem; align-items: flex-start; font-size: 13px; line-height: 1.5; padding: .6rem .75rem; border-radius: 12px; background: var(--danger-soft); color: var(--text); margin: .5rem 0; }
.alert svg { flex: none; color: var(--danger); margin-top: 2px; }
.code-row { display: flex; gap: 1rem; align-items: center; margin: .7rem 0 .3rem; flex-wrap: wrap; justify-content: center; }
.digits { display: grid; grid-template-columns: repeat(4, auto); gap: .35rem .85rem; font-family: var(--mono); font-size: 16px; letter-spacing: .04em; padding: .7rem .9rem; background: var(--side-hover); border-radius: 12px; }
.qr { width: 150px; height: 150px; background: #fff; border-radius: 12px; padding: 4px; }
.qr :deep(svg) { width: 100%; height: 100%; display: block; }
.cam { position: relative; width: 180px; height: 180px; border-radius: 12px; overflow: hidden; background: #000; }
.cam video { width: 100%; height: 100%; object-fit: cover; }
.cam .aim { position: absolute; inset: 0; margin: auto; color: rgba(255, 255, 255, .85); }
.result { display: flex; gap: .4rem; align-items: flex-start; font-size: 13px; }
.result svg { flex: none; margin-top: 2px; }
.result.ok { color: var(--ok); font-weight: 600; }
.result.bad { color: var(--danger); }
.actions { gap: .5rem; margin-top: .7rem; }
.actions button { display: inline-flex; align-items: center; gap: .35rem; }
.foot { margin-top: .7rem !important; }
</style>
