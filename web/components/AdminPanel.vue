<script setup lang="ts">
// Server admin: who may use this deployment's Workers AI (src/server/admin.ts).
import { onMounted, ref } from "vue";
import { adminUsers, guard, setUserAi, toast, ui, type AdminUser } from "../session.js";
import { Search, ShieldCheck, X } from "@lucide/vue";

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
    toast(u.ai ? `已给 ${u.name} 开通本站 AI` : `已关闭 ${u.name} 的本站 AI`);
  } finally {
    busy.value = "";
  }
});
const day = (t: number) => new Date(t).toLocaleDateString();
</script>

<template>
  <div class="overlay" @click.self="$emit('close')">
    <section id="adminPanel" class="dialog">
      <header class="row">
        <h3 class="grow row"><ShieldCheck :size="18" />管理</h3>
        <button class="icon-btn" title="关闭" @click="$emit('close')"><X /></button>
      </header>
      <p class="muted small">
        本站自带的 AI（Cloudflare Workers AI）费用记在部署者的账户上。新注册的账号默认不能用，在这里给信任的人开通。
        没开通的人仍然可以用自己的 API Key 或群主共享的 Key。这里只显示账号 ID 和注册日期，看不到显示名、群和消息。
      </p>
      <form class="row" @submit.prevent="load">
        <input id="adminSearch" v-model="q" class="grow" placeholder="按 ID 搜索" autocomplete="off" />
        <button class="icon-btn" title="搜索"><Search /></button>
      </form>
      <p class="muted small">共 {{ total }} 个账号{{ users.length < total ? `，显示最新的 ${users.length} 个` : "" }}</p>
      <ul id="adminUsers" class="users">
        <li v-for="u in users" :key="u.name" class="row" :data-user="u.name">
          <span class="grow">
            <code>{{ u.name }}</code>
            <span v-if="u.name === ui.me?.name" class="muted small">（我）</span>
            <span v-if="u.admin" class="muted small">管理员</span>
            <br /><span class="muted small">{{ day(u.createdAt) }} 注册</span>
          </span>
          <label class="row small">
            <input type="checkbox" class="ai-toggle" :checked="u.ai" :disabled="u.admin || busy === u.name" @change="toggle(u)" />本站 AI
          </label>
        </li>
      </ul>
      <p id="adminVersion" class="muted small">
        Veil {{ version }} ·
        <a href="https://github.com/JohnSmith-dink/veil/blob/main/CHANGELOG.md" target="_blank" rel="noopener noreferrer">更新记录</a> ·
        <a href="https://github.com/JohnSmith-dink/veil/blob/main/docs/upgrade.md" target="_blank" rel="noopener noreferrer">怎么升级</a>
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
</style>
