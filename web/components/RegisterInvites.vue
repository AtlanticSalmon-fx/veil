<script setup lang="ts">
// Registration invites: single-use links that let someone new create an
// account on this deployment (src/server/invites.ts).
import { onMounted, ref } from "vue";
import { createRegInvite, guard, listRegInvites, revokeRegInvite, toast, type RegInvite } from "../session.js";
import { Copy, UserPlus, X } from "@lucide/vue";

const list = ref<RegInvite[]>([]);
const mode = ref<"invite" | "open">("invite");
const fresh = ref<{ id: string; url: string } | null>(null);
const busy = ref(false);

const load = async () => {
  const r = await listRegInvites();
  list.value = r.invites;
  mode.value = r.mode;
};
onMounted(() => load().catch(() => {}));

const make = guard(async () => {
  busy.value = true;
  try {
    fresh.value = await createRegInvite();
    await load();
  } finally {
    busy.value = false;
  }
});
const revoke = guard(async (id: string) => {
  await revokeRegInvite(id);
  if (fresh.value?.id === id) fresh.value = null;
  await load();
});
const copy = (text: string) => navigator.clipboard?.writeText(text).then(() => toast("注册邀请链接已复制"));
const day = (t: number) => new Date(t).toLocaleDateString();
const state = (i: RegInvite) => (i.usedBy ? `已被 ${i.usedBy} 使用` : i.expiresAt <= Date.now() ? "已过期" : `未使用，${day(i.expiresAt)} 前有效`);
</script>

<template>
  <div id="regInvites" class="field">
    <div class="muted small row"><UserPlus :size="14" />邀请新用户注册</div>
    <p v-if="mode === 'open'" class="muted small">这个部署允许任何人注册，不需要邀请。</p>
    <template v-else>
      <p class="muted small">这个部署只允许受邀请的人注册。每个链接只能用一次，7 天内有效。</p>
      <button id="makeRegInvite" class="small" :disabled="busy" @click="make">生成注册邀请链接</button>
      <div v-if="fresh" class="row" style="margin-top: .4rem">
        <input id="regInviteLink" class="grow small" :value="fresh.url" readonly @focus="($event.target as HTMLInputElement).select()" />
        <button class="small ico" title="复制链接" @click="copy(fresh.url)"><Copy :size="14" /></button>
      </div>
      <p v-if="fresh" class="muted small">链接只显示这一次，服务器上只存它的哈希。</p>
      <ul v-if="list.length" class="small invites">
        <li v-for="i in list" :key="i.id" class="row">
          <span class="grow muted">{{ day(i.createdAt) }} 生成 · {{ state(i) }}</span>
          <button v-if="!i.usedBy && i.expiresAt > Date.now()" class="link small" title="撤销" @click="revoke(i.id)"><X :size="14" /></button>
        </li>
      </ul>
    </template>
  </div>
</template>

<style scoped>
.invites { list-style: none; padding: 0; margin: .4rem 0 0; }
.invites li { padding: .15rem 0; }
.ico { display: inline-grid; place-items: center; width: 36px; height: 36px; padding: 0; }
</style>
