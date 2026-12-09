<script setup lang="ts">
import { computed, ref } from "vue";
import { guard, room, toast, ui } from "../session.js";
import type { Role } from "../../src/client/veil.js";
import AiSettings from "./AiSettings.vue";

const props = defineProps<{ id: string }>();
defineEmits<{ close: [] }>();
const c = computed(() => (void ui.tick, room(props.id)?.client));
const addName = ref("");
const newName = ref("");
const busy = ref(false);

const roleLabel: Record<Role, string> = { owner: "群主", admin: "管理员", member: "" };
const members = computed(() => {
  void ui.tick;
  const cl = c.value;
  if (!cl) return [];
  const order: Record<string, number> = { owner: 0, admin: 1, member: 2 };
  return cl.members
    .map((u) => ({ user: u, role: (cl.roles.get(u) ?? "member") as Role, devices: cl.deviceCount(u) }))
    .sort((a, b) => order[a.role] - order[b.role] || a.user.localeCompare(b.user));
});
const myRole = computed(() => (void ui.tick, c.value?.role));
const active = computed(() => (void ui.tick, !!c.value?.state && !c.value.removed && c.value.connected));

const canRemove = (u: string, role: Role) =>
  u !== ui.me?.name && role !== "owner" && (myRole.value === "owner" || (myRole.value === "admin" && role === "member"));

function busyRun(fn: () => Promise<unknown>) {
  return guard(async () => {
    busy.value = true;
    try {
      await fn();
    } finally {
      busy.value = false;
    }
  })();
}

const add = () =>
  busyRun(async () => {
    const u = addName.value.trim().toLowerCase();
    if (!u) return;
    await c.value!.add(u);
    addName.value = "";
    toast(`已邀请 ${u}`);
  });
const remove = (u: string) => {
  if (!confirmRemove.value || confirmRemove.value !== u) {
    confirmRemove.value = u;
    return;
  }
  confirmRemove.value = "";
  busyRun(() => c.value!.remove(u));
};
const confirmRemove = ref("");
const setRole = (u: string, r: "admin" | "member") => busyRun(() => c.value!.setRole(u, r));
const aiOn = computed(() => (void ui.tick, !!c.value?.aiEnabled));
const team = computed(() => (void ui.tick, c.value?.teamAi));
const editTeam = ref(false);
const toggleAi = () =>
  busyRun(async () => {
    const on = !aiOn.value;
    await c.value!.setAiEnabled(on);
    toast(on ? "已开启本群的 @AI" : "已关闭本群的 @AI");
  });

const rename = () =>
  busyRun(async () => {
    const n = newName.value.trim();
    if (!n) return;
    await c.value!.rename(n);
    newName.value = "";
  });
const rotate = () => busyRun(async () => (await c.value!.rotate(), toast("已更新你的密钥")));
</script>

<template>
  <aside v-if="c" id="membersPanel" class="panel">
    <header class="row">
      <b class="grow">成员（{{ members.length }}）</b>
      <button class="link" @click="$emit('close')">关闭</button>
    </header>

    <form v-if="c.canManage && active" class="row add" @submit.prevent="add">
      <input id="addName" v-model="addName" class="grow" placeholder="用户名" autocomplete="off" />
      <button id="add" class="primary" :disabled="busy || !addName.trim()">邀请</button>
    </form>
    <p v-if="c.canManage && active" class="muted small hint">对方需要至少登录过一次 Veil，他的所有设备会一起加入。新成员看不到入群之前的消息。</p>

    <ul id="members" class="members">
      <li v-for="m in members" :key="m.user" :data-user="m.user" class="row">
        <span class="avatar">{{ m.user.slice(0, 1).toUpperCase() }}</span>
        <span class="grow">
          {{ m.user }}<span v-if="m.user === ui.me?.name" class="muted">（我）</span>
          <span v-if="m.devices > 1" class="muted small devices" :title="`${m.devices} 台设备都在群里，各有各的密钥`"> · {{ m.devices }} 台设备</span>
        </span>
        <span v-if="roleLabel[m.role]" class="badge">{{ roleLabel[m.role] }}</span>
        <span class="actions">
          <button
            v-if="myRole === 'owner' && m.role !== 'owner' && active"
            class="link small"
            :disabled="busy"
            @click="setRole(m.user, m.role === 'admin' ? 'member' : 'admin')"
          >{{ m.role === "admin" ? "取消管理员" : "设为管理员" }}</button>
          <button v-if="canRemove(m.user, m.role) && active" class="link small danger remove" :disabled="busy" @click="remove(m.user)">
            {{ confirmRemove === m.user ? "确认移出" : "移出" }}
          </button>
        </span>
      </li>
    </ul>

    <div v-if="active" class="section">
      <div class="muted small">群名（加密，只有成员能看到）</div>
      <form class="row" @submit.prevent="rename">
        <input id="renameInput" v-model="newName" class="grow" :placeholder="c.groupName || '未命名'" maxlength="100" />
        <button :disabled="busy || !newName.trim()">改名</button>
      </form>
    </div>

    <div v-if="c.state" id="aiSection" class="section small">
      <div class="row">
        <b class="grow">@AI</b>
        <span id="aiStatus" class="badge">{{ aiOn ? "已开启" : "已关闭" }}</span>
      </div>
      <p class="muted">
        开启后，成员可以 @AI 提问：提问和他们勾选的消息会离开加密范围，交给 AI 处理（每次发出前都要提问者确认）。只有群主能开关。
      </p>
      <button v-if="myRole === 'owner' && active" id="toggleAi" :disabled="busy" @click="toggleAi">{{ aiOn ? "关闭 @AI" : "开启 @AI" }}</button>
      <template v-if="aiOn">
        <p id="teamKeyStatus" class="muted">
          <template v-if="team">共享 Key：已由群主设置（{{ team.model }}），大家直接 @AI 就行。</template>
          <template v-else-if="ui.workersAi.available">共享 Key：没有。默认用本站自带的 Workers AI（提问会经过本站服务器），成员也可以填自己的 Key。</template>
          <template v-else>共享 Key：没有。每个人要在左上角的「AI」里填自己的 Key。</template>
        </p>
        <button v-if="myRole === 'owner' && active" id="editTeamKey" @click="editTeam = true">{{ team ? "更换 / 移除共享 Key" : "设置共享 Key" }}</button>
      </template>
    </div>
    <AiSettings v-if="editTeam" :team-room="id" @close="editTeam = false" />
    <div v-if="c.state" class="section small">
      <div class="muted">群指纹（所有成员应看到相同的值）</div>
      <code id="fingerprint">{{ c.fingerprint }}</code>
      <div class="muted">epoch {{ c.epoch }}</div>
      <button v-if="active" id="rotate" class="small" :disabled="busy" style="margin-top: .5rem" @click="rotate">更新我的密钥</button>
    </div>
  </aside>
</template>

<style scoped>
.panel { border-left: 1px solid var(--line); background: var(--panel); padding: .8rem 1rem; overflow-y: auto; min-height: 0; }
.add { margin: .8rem 0 .3rem; }
.hint { margin: 0 0 .5rem; }
.members { list-style: none; padding: 0; margin: .5rem 0; }
.members li { padding: .35rem 0; gap: .5rem; flex-wrap: wrap; }
.avatar { width: 28px; height: 28px; border-radius: 50%; background: var(--accent-soft); color: var(--accent); display: grid; place-items: center; font-weight: 600; font-size: 13px; }
.actions { display: flex; }
.section { border-top: 1px solid var(--line); padding-top: .7rem; margin-top: .7rem; }
.section form { margin-top: .3rem; }
code { word-break: break-all; }
</style>
