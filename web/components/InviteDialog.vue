<script setup lang="ts">
import { computed, ref } from "vue";
import { acceptInvite, dismissInvite, guard, roomTitle, sortedRooms, toast, ui } from "../session.js";
import { UserPlus } from "@lucide/vue";

const busy = ref(false);
const self = computed(() => ui.invite === ui.me?.name);
/** Groups I may add people to, that this person is not in yet. */
const groups = computed(() =>
  sortedRooms().filter((r) => r.client.state && !r.client.removed && r.info && r.client.canManage && !r.client.members.includes(ui.invite)),
);
const pick = (id: string) =>
  guard(async () => {
    busy.value = true;
    try {
      const who = ui.invite;
      const r = await acceptInvite(id);
      if (r) toast(r.missing ? `已邀请 ${who}，还有 ${r.missing} 台设备等它上线后自动加入` : `已邀请 ${who}`);
    } finally {
      busy.value = false;
    }
  })();
</script>

<template>
  <div class="overlay" @click.self="dismissInvite">
    <section id="inviteDialog" class="card dialog">
      <header class="row">
        <h3 class="grow row"><UserPlus :size="18" />邀请链接</h3>
        <button class="link" @click="dismissInvite">关闭</button>
      </header>
      <template v-if="self">
        <p>这是你自己的邀请链接。把它发给群主或管理员，他们打开后就能把你加进群。</p>
      </template>
      <template v-else>
        <p>把 <code id="inviteId">{{ ui.invite }}</code> 加进哪个群？</p>
        <p class="muted small">对方的显示名要等 TA 进群后才看得到（它只在群里加密传递）。TA 看不到入群之前的消息。</p>
        <ul v-if="groups.length" class="list">
          <li v-for="g in groups" :key="g.id" class="row" :data-room="g.id">
            <b class="grow">{{ roomTitle(g) }}</b>
            <button class="primary small invite-to" :disabled="busy" @click="pick(g.id)">加进这个群</button>
          </li>
        </ul>
        <p v-else class="muted small">你还没有可以加人的群（需要是群主或管理员）。先新建一个群吧。</p>
      </template>
    </section>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, .35); display: flex; align-items: center; justify-content: center; z-index: 20; padding: 1rem; }
.dialog { width: 100%; max-width: 420px; max-height: 90vh; overflow-y: auto; margin: 0; display: flex; flex-direction: column; gap: .3rem; }
.dialog h3 { margin: 0; gap: .4rem; }
.dialog p { margin: .3rem 0; }
.list { list-style: none; padding: 0; margin: .3rem 0; }
.list li { padding: .4rem 0; gap: .6rem; border-top: 1px solid var(--line); }
code { word-break: break-all; }
</style>
