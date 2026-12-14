<script setup lang="ts">
// Server admin: who may use this deployment's Workers AI (src/server/admin.ts),
// reports and suspended accounts (src/server/moderation.ts), and whether the
// deployment is healthy: backups, errors, AI use (src/server/ops.ts).
import { computed, onMounted, ref } from "vue";
import { guard, ssoName, toast, ui } from "../session.js";
import { adminReports, adminUsers, dismissReport, opsAlertTest, opsBackupNow, opsStatus, setUserAi, setUserSuspended, unlinkUserSso, type AdminReport, type AdminUser, type OpsStatus } from "../api.js";
import { BellRing, DatabaseBackup, Flag, Search, ShieldCheck, TriangleAlert, X } from "@lucide/vue";
import { $t, locale } from "../i18n/index.js";
import T from "../i18n/T.vue";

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

// ---- reports and suspending (src/server/moderation.ts) ---------------------------

const reports = ref<AdminReport[]>([]);
const showHandled = ref(false);
const loadReports = guard(async () => {
  const r = await adminReports(showHandled.value);
  reports.value = r.reports;
  if (ui.me) ui.me.reports = r.open;
});
onMounted(loadReports);
const reasonText = computed<Record<AdminReport["reason"], string>>(() => ({
  spam: $t("垃圾信息或广告"),
  harassment: $t("骚扰、威胁或辱骂"),
  illegal: $t("违法内容"),
  other: $t("其他"),
}));
/** Suspending takes two clicks: the account (or report) waiting for the second. */
const confirming = ref("");
const suspend = guard(async (name: string, on: boolean, key?: string) => {
  const k = key ?? name;
  if (on && confirming.value !== k) return void (confirming.value = k);
  confirming.value = "";
  busy.value = name;
  try {
    await setUserSuspended(name, on);
    toast(on ? $t("已停用 {name}：它的登录和设备都已失效", { name }) : $t("已恢复 {name}：它可以重新登录，再用恢复密钥登记设备", { name }));
    await Promise.all([load(), loadReports()]);
  } finally {
    busy.value = "";
  }
});
/** Unlink an account from the identity provider (two clicks, like suspending). */
const unlink = guard(async (name: string) => {
  const k = `sso:${name}`;
  if (confirming.value !== k) return void (confirming.value = k);
  confirming.value = "";
  busy.value = name;
  try {
    await unlinkUserSso(name);
    toast($t("已解除 {user} 和{name}的关联：它的登录已失效，本人要用恢复密钥找回账号", { user: name, name: ssoName() }));
    await load();
  } finally {
    busy.value = "";
  }
});
const dismiss = guard(async (r: AdminReport) => {
  await dismissReport(r.id);
  toast($t("已忽略这条举报"));
  await Promise.all([load(), loadReports()]);
});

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
      <div id="adminReports" class="reports">
        <div class="row">
          <h4 class="grow row"><Flag :size="15" />{{ $t('举报') }}<span v-if="ui.me?.reports" class="count">{{ ui.me.reports }}</span></h4>
          <label class="row small"><input id="showHandled" v-model="showHandled" type="checkbox" @change="loadReports" />{{ $t('显示已处理的') }}</label>
        </div>
        <p v-if="!reports.length" class="muted small">{{ showHandled ? $t('没有举报') : $t('没有待处理的举报') }}</p>
        <ul v-else class="users">
          <li v-for="r in reports" :key="r.id" class="report" :data-report="r.id" :data-user="r.reported">
            <div class="small">
              <T msg="{s1} 举报了 {s2}"><template #s1><code>{{ r.reporter }}</code></template><template #s2><code>{{ r.reported }}</code></template></T>
              · <b>{{ reasonText[r.reason] }}</b> · <span class="muted">{{ when(r.createdAt) }}</span>
            </div>
            <p v-if="r.note" class="note small">{{ r.note }}</p>
            <template v-if="r.messages.length">
              <blockquote v-for="(m, k) in r.messages" :key="k" class="quote small">{{ m.text }}<span class="muted"> · {{ when(m.at) }}</span></blockquote>
              <p class="muted small">{{ $t('上面的文字是举报人从自己设备上附上的，服务器没法核实是不是对方真的发过。') }}</p>
            </template>
            <p v-else class="muted small">{{ $t('举报人没有附上消息内容。') }}</p>
            <div class="row acts">
              <span v-if="r.handledAt" class="muted small grow">{{ r.outcome === "suspended" ? $t('已停用账号') : $t('已忽略') }} · {{ when(r.handledAt) }}</span>
              <span v-else class="grow"></span>
              <button v-if="!r.suspended" class="small danger suspend" :disabled="busy === r.reported" @click="suspend(r.reported, true, r.id)">{{ confirming === r.id ? $t('确认停用') : $t('停用这个账号') }}</button>
              <span v-else class="badge">{{ $t('已停用') }}</span>
              <button v-if="!r.handledAt" class="small dismiss" @click="dismiss(r)">{{ $t('忽略') }}</button>
            </div>
          </li>
        </ul>
      </div>
      <p class="muted small">
        {{ $t('停用的账号不能再登录，现有的登录和设备立刻失效，各个群会把它的设备移出加密群；账号 ID 保留，别人不能再用这个 ID 注册。恢复后对方可以重新登录，再用恢复密钥登记设备。') }}
      </p>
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
            <span v-if="u.suspendedAt" class="badge suspended">{{ $t('已停用') }}</span>
            <span v-if="u.sso" class="badge sso">{{ $t('已关联{name}', { name: ssoName() }) }}</span>
            <span v-if="u.ssoLockedAt && !u.suspendedAt" class="badge suspended sso-locked" :title="$t('{name}那边不再认可这个账号，它已在所有设备上退出；重新登录后恢复', { name: ssoName() })">{{ $t('{day} 起已锁定', { day: day(u.ssoLockedAt) }) }}</span>
            <span v-if="u.ssoRemoved" class="muted small sso-removed">{{ $t('（锁定太久自动停用，重新用{name}登录即恢复）', { name: ssoName() }) }}</span>
            <span v-if="u.ssoUnchecked" class="muted small sso-unchecked" :title="$t('{name}没有给刷新令牌，没法定时核对这个账号', { name: ssoName() })">{{ $t('无法核对') }}</span>
            <br /><span class="muted small">{{ $t('{day} 注册', { day: day(u.createdAt) }) }}</span><span v-if="u.reports" class="muted small">{{ $t('，{n} 条待处理举报', { n: u.reports }) }}</span>
          </span>
          <button v-if="u.sso" class="small unlink" :disabled="busy === u.name" @click="unlink(u.name)">{{ confirming === `sso:${u.name}` ? $t('确认解除') : $t('解除关联') }}</button>
          <button v-if="u.suspendedAt" class="small unsuspend" :disabled="busy === u.name" @click="suspend(u.name, false)">{{ $t('恢复') }}</button>
          <button v-else-if="!u.admin" class="small danger suspend" :disabled="busy === u.name" @click="suspend(u.name, true)">{{ confirming === u.name ? $t('确认停用') : $t('停用') }}</button>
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
.reports { margin: .2rem 0 .4rem; }
.reports h4 { margin: .3rem 0; font-size: 14px; gap: .35rem; }
.reports .count { font-size: 11px; background: var(--danger); color: #fff; border-radius: 999px; padding: 0 .45rem; }
.report { display: block; }
.report .note { margin: .3rem 0 0; white-space: pre-wrap; word-break: break-word; }
.report .quote { margin: .35rem 0 0; padding: .4rem .65rem; border-left: 3px solid var(--line); background: var(--panel); border-radius: 8px; white-space: pre-wrap; word-break: break-word; }
.report p { margin: .3rem 0 0; }
.report .acts { gap: .4rem; margin-top: .4rem; }
.badge.suspended { color: var(--danger); }
.warn { background: var(--warn-bg); color: var(--warn-text); border: 1px solid var(--warn-line); border-radius: 10px; padding: .4rem .6rem; gap: .45rem; margin: 0 0 .4rem; align-items: flex-start; }
.warn svg { flex: none; margin-top: .1rem; }
</style>
