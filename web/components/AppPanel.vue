<script setup lang="ts">
// The Android app's own settings (app/android, VeilLock / VeilUpdate): app lock,
// the recent-apps picture, screenshots, updates. Kept in the app, not on the
// server and not in this page: they belong to this phone.
import { onMounted, ref } from "vue";
import { appCheckUpdate, appSetSettings, appSettings, type AppSettings } from "../appPush.js";
import { CHANGE_SERVER_URL } from "../app.js";
import { guard } from "../session.js";
import { $t } from "../i18n/index.js";
import { Fingerprint, RefreshCw, Smartphone, X } from "@lucide/vue";

defineEmits<{ close: [] }>();

const s = ref<AppSettings | null>(null);
const missing = ref(false);
const busy = ref(false);
const updateText = ref("");
const host = location.host;

onMounted(async () => {
  s.value = await appSettings().catch(() => ((missing.value = true), null));
});

function why(e: unknown): Error {
  const m = (e as Error)?.message;
  if (m === "no-screen-lock") return new Error($t("这台手机还没设置锁屏（指纹、面容或密码），先在系统设置里设置好"));
  if (m === "cancelled") return new Error($t("没有通过验证，应用锁没打开"));
  return e instanceof Error ? e : new Error(String(e));
}

const error = ref("");
async function set(change: Partial<AppSettings>, ev?: Event) {
  busy.value = true;
  error.value = "";
  try {
    s.value = await appSetSettings(change);
  } catch (e) {
    error.value = why(e).message;
    // The box was ticked by the tap; the setting did not change.
    const box = ev?.target as HTMLInputElement | undefined;
    if (box?.type === "checkbox") box.checked = !box.checked;
  } finally {
    busy.value = false;
  }
}

const check = guard(async () => {
  busy.value = true;
  updateText.value = $t("正在检查…");
  try {
    const r = await appCheckUpdate();
    updateText.value = r.newer ? $t("有新版本 {v}", { v: r.latest }) : $t("已经是最新版本（{v}）", { v: r.current });
  } catch (e) {
    const m = (e as Error)?.message;
    updateText.value = m === "unavailable" ? $t("这个版本的 App 不检查更新（调试版或自己编译的版本）") : $t("连不上 GitHub，过一会儿再试");
  } finally {
    busy.value = false;
  }
});
const lockAfter = (e: Event) => set({ lockAfter: Number((e.target as HTMLSelectElement).value) });
</script>

<template>
  <div class="overlay" @click.self="$emit('close')">
    <section id="appPanel" class="dialog">
      <header class="row">
        <h3 class="grow row"><Smartphone :size="18" />{{ $t('App 设置') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="$emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
      </header>

      <p v-if="missing" id="appOld" class="muted small">{{ $t('这个版本的 App 还没有这些设置，更新 App 之后就有了。') }}</p>
      <template v-else-if="s">
        <div class="field">
          <label class="row check">
            <input id="appLock" type="checkbox" :checked="s.lock" :disabled="busy || (!s.canLock && !s.lock)" @change="(e) => set({ lock: !s!.lock }, e)" />
            <span class="grow row"><Fingerprint :size="16" />{{ $t('打开 Veil 时验证指纹、面容或锁屏密码') }}</span>
          </label>
          <p v-if="error" id="appError" class="err small" role="alert">{{ error }}</p>
          <p v-else-if="!s.canLock && !s.lock" class="muted small">{{ $t('这台手机还没设置锁屏（指纹、面容或密码），先在系统设置里设置好') }}</p>
          <label v-if="s.lock" class="row check">
            <span class="grow">{{ $t('离开多久后要验证') }}</span>
            <select id="appLockAfter" :value="s.lockAfter" :disabled="busy" @change="lockAfter">
              <option :value="0">{{ $t('每次') }}</option>
              <option :value="60">{{ $t('1 分钟') }}</option>
              <option :value="1800">{{ $t('30 分钟') }}</option>
            </select>
          </label>
          <p class="muted small">{{ $t('防的是拿到你已解锁手机的人。聊天记录的加密不变。') }}</p>
        </div>

        <div class="field">
          <label class="row check">
            <input id="appHideRecents" type="checkbox" :checked="s.hideRecents || s.lock" :disabled="busy || s.lock" @change="(e) => set({ hideRecents: !s!.hideRecents }, e)" />
            <span class="grow">{{ $t('在最近任务里隐藏聊天内容') }}</span>
          </label>
          <p v-if="s.lock" class="muted small">{{ $t('打开应用锁时总是隐藏。') }}</p>
          <label class="row check">
            <input id="appNoShots" type="checkbox" :checked="s.noScreenshots" :disabled="busy" @change="(e) => set({ noScreenshots: !s!.noScreenshots }, e)" />
            <span class="grow">{{ $t('禁止截屏和录屏') }}</span>
          </label>
          <p class="muted small">{{ $t('安卓 12 及更早的版本上，隐藏最近任务里的内容也会禁止截屏。') }}</p>
        </div>

        <div class="field">
          <b>{{ $t('更新') }}</b>
          <template v-if="s.canUpdate">
            <label class="row check">
              <input id="appUpdates" type="checkbox" :checked="s.updates" :disabled="busy" @change="(e) => set({ updates: !s!.updates }, e)" />
              <span class="grow">{{ $t('每天检查一次有没有新版本') }}</span>
            </label>
            <p class="muted small">{{ $t('向 GitHub 查询最新发布的版本，不带任何账号或聊天信息。有新版本时提示下载，安卓只接受同一签名的更新。') }}</p>
            <div class="row gap">
              <button id="appCheckUpdate" class="ico-btn" :disabled="busy" @click="check"><RefreshCw :size="15" />{{ $t('现在检查') }}</button>
              <span id="appUpdateState" class="muted small">{{ updateText }}</span>
            </div>
          </template>
          <p v-else class="muted small">{{ $t('这个版本的 App 不检查更新（调试版或自己编译的版本）') }}</p>
          <p id="appVersion" class="muted small">{{ $t('App 版本 {v}', { v: s.version }) }}</p>
        </div>
      </template>

      <div class="field">
        <b>{{ $t('服务器') }}</b>
        <div class="row gap">
          <span id="appHost" class="grow mono">{{ host }}</span>
          <a :href="CHANGE_SERVER_URL" class="small">{{ $t('更换服务器') }}</a>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.dialog { max-width: 440px; }
.check { margin-top: .5rem; cursor: pointer; gap: .5rem; }
.check .row { gap: .4rem; }
.gap { gap: .6rem; margin-top: .5rem; }
.mono { font-family: var(--mono); font-size: 13px; overflow: hidden; text-overflow: ellipsis; }
</style>
