<script setup lang="ts">
// Server admin: who may use this deployment's Workers AI (src/server/admin.ts),
// and whether the deployment is healthy: backups, errors, AI use (src/server/ops.ts).
import { onMounted, ref } from "vue";
import { guard, toast, ui } from "../session.js";
import { adminUsers, opsAlertTest, opsBackupNow, opsStatus, setUserAi, type AdminUser, type OpsStatus } from "../api.js";
import { BellRing, DatabaseBackup, Search, ShieldCheck, TriangleAlert, X } from "@lucide/vue";
import { $t, locale } from "../i18n/index.js";

defineEmits<{ close: [] }>();

const version = __VEIL_VERSION__;
const q = ref("");
const users = ref<AdminUser[]>([]);
const total = ref(0);
const busy = ref("");

const load = guard(async () => {
  const r = await adminUsers(q.value.trim());
  users.value = r.users;
  total.value = r.total;
});
onMounted(load);

const toggle = guard(async (u: AdminUser) => {
  busy.value = u.name;
  try {
    await setUserAi(u.name, !u.ai);
    u.ai = !u.ai;
    toast(u.ai ? $t("已给 {name} 开通本站 AI", { name: u.name }) : $t("已关闭 {name} 的本站 AI", { name: u.name }));
  } finally {
    busy.value = "";
  }
});
const day = (t: number) => new Date(t).toLocaleDateString(locale());

const ops = ref<OpsStatus | null>(null);
const opsBusy = ref("");
const loadOps = guard(async () => {
  ops.value = await opsStatus();
});
onMounted(loadOps);
const backupNow = guard(async () => {
  opsBusy.value = "backup";
  try {
    await opsBackupNow();
    toast($t("已备份数据库"));
    await loadOps();
  } finally {
    opsBusy.value = "";
  }
});
const alertTest = guard(async () => {
  opsBusy.value = "alert";
  try {
    await opsAlertTest();
    toast($t("测试报警已发出，去看看收到没有"));
  } finally {
    opsBusy.value = "";
  }
});
const when = (t: number) => new Date(t).toLocaleString(locale(), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const size = (n = 0) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
</script>

<template>
  <div class="overlay" @click.self="$emit('close')">
    <section id="adminPanel" class="dialog">
      <header class="row">
        <h3 class="grow row"><ShieldCheck :size="18" />{{ $t('管理') }}</h3>
        <button class="icon-btn" :title="$t('关闭')" @click="$emit('close')"><X /></button>
      </header>
      <div v-if="ops" id="opsStatus" class="ops">
        <p v-for="w in ops.warnings" :key="w.kind" class="warn small row" :data-warn="w.kind"><TriangleAlert :size="15" /><span class="grow">{{ w.text }}</span></p>
        <div class="row line">
          <DatabaseBackup :size="16" />
          <span id="opsBackup" class="grow small">
            <template v-if="!ops.backup.enabled">{{ $t('数据库备份已关闭') }}</template>
            <template v-else-if="ops.backup.last?.ok">{{ $t('数据库上次备份：{when}（{size}）', { when: when(ops.backup.last.at), size: size(ops.backup.last.bytes) }) }}<br /><span class="muted">{{ $t('每天自动备份一次，保留 {keepDays} 天，现有 {backupCount} 份', { keepDays: ops.backup.keepDays, backupCount: ops.backupCount }) }}</span></template>
            <template v-else>{{ $t('数据库还没有备份') }}<br /><span class="muted">{{ $t('每天自动备份一次，保留 {keepDays} 天', { keepDays: ops.backup.keepDays }) }}</span></template>
          </span>
          <button v-if="ops.backup.enabled" id="opsBackupNow" class="small" :disabled="!!opsBusy" @click="backupNow">{{ $t('立即备份') }}</button>
        </div>
        <div class="row line">
          <BellRing :size="16" />
          <span id="opsCounts" class="grow small">
            {{ $t('最近 24 小时：出错的请求 {n} 个', { n: ops.errors.last24h }) }}<template v-if="ops.ai.offered">{{ $t('，本站 AI 调用 {n} 次', { n: ops.ai.last24h }) }}</template><br />
            <span class="muted">{{ ops.webhook ? $t('超过阈值会发到部署者配置的报警地址') : $t('没有配置报警地址，超过阈值只在这里显示') }}</span>
          </span>
          <button v-if="ops.webhook" id="opsAlertTest" class="small" :disabled="!!opsBusy" @click="alertTest">{{ $t('发送测试报警') }}</button>
        </div>
      </div>
      <p class="muted small">
        {{ $t('本站自带的 AI（Cloudflare Workers AI）费用记在部署者的账户上。新注册的账号默认不能用，在这里给信任的人开通。没开通的人仍然可以用自己的 API Key 或群主共享的 Key。这里只显示账号 ID 和注册日期，看不到显示名、群和消息。') }}
      </p>
      <form class="row" @submit.prevent="load">
        <input id="adminSearch" v-model="q" class="grow" :placeholder="$t('按 ID 搜索')" autocomplete="off" />
        <button class="icon-btn" :title="$t('搜索')"><Search /></button>
      </form>
      <p class="muted small">{{ users.length < total ? $t('共 {total} 个账号，显示最新的 {n} 个', { total, n: users.length }) : $t('共 {total} 个账号', { total }) }}</p>
      <ul id="adminUsers" class="users">
        <li v-for="u in users" :key="u.name" class="row" :data-user="u.name">
          <span class="grow">
            <code>{{ u.name }}</code>
            <span v-if="u.name === ui.me?.name" class="muted small">{{ $t('（我）') }}</span>{{ " " }}
            <span v-if="u.admin" class="muted small">{{ $t('管理员') }}</span>
            <br /><span class="muted small">{{ $t('{day} 注册', { day: day(u.createdAt) }) }}</span>
          </span>
          <label class="row small">
            <input type="checkbox" class="ai-toggle" :checked="u.ai" :disabled="u.admin || busy === u.name" @change="toggle(u)" />{{ $t('本站 AI') }}
          </label>
        </li>
      </ul>
      <p id="adminVersion" class="muted small">
        Veil {{ version }} ·
        <a href="https://github.com/AtlanticSalmon-fx/veil/blob/main/CHANGELOG.md" target="_blank" rel="noopener noreferrer">{{ $t('更新记录') }}</a> ·
        <a href="https://github.com/AtlanticSalmon-fx/veil/blob/main/docs/upgrade.md" target="_blank" rel="noopener noreferrer">{{ $t('怎么升级') }}</a>
      </p>
    </section>
  </div>
</template>

<style scoped>
.dialog { max-width: 480px; }
.users { list-style: none; padding: 0; margin: 0; }
.users li { padding: .45rem 0; border-top: 1px solid var(--line); gap: .5rem; }
.users code { word-break: break-all; }
label { gap: .3rem; white-space: nowrap; }
.ops { margin: .2rem 0 .6rem; }
.ops .line { padding: .45rem 0; border-top: 1px solid var(--line); gap: .55rem; align-items: flex-start; }
.ops .line:last-child { border-bottom: 1px solid var(--line); }
.ops .line > svg { margin-top: .15rem; flex: none; color: var(--muted, inherit); }
.ops button { white-space: nowrap; }
.warn { background: var(--warn-bg); color: var(--warn-text); border: 1px solid var(--warn-line); border-radius: 10px; padding: .4rem .6rem; gap: .45rem; margin: 0 0 .4rem; align-items: flex-start; }
.warn svg { flex: none; margin-top: .1rem; }
</style>
