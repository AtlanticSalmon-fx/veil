<script setup lang="ts">
// Invitations to groups waiting for my answer (src/server/consent.ts). The
// server does not know group names, so this says who invited and how big
// the group is; the name shows once I am in.
import { ref } from "vue";
import { answerRoomInvite, guard, ui } from "../session.js";
import { Check, Clock, UsersRound, X } from "@lucide/vue";
import { $t } from "../i18n/index.js";
import T from "../i18n/T.vue";

const busy = ref("");
const answer = (room: string, yes: boolean) =>
  guard(async () => {
    busy.value = room;
    try {
      await answerRoomInvite(room, yes);
    } finally {
      busy.value = "";
    }
  })();
</script>

<template>
  <ul v-if="ui.joining.length" id="joining" class="invites">
    <li v-for="i in ui.joining" :key="i.room" :data-room="i.room">
      <div class="row text"><Clock :size="16" /><span class="grow">{{ $t('正在加入一个 {n} 人的群', { n: i.memberCount }) }}</span></div>
      <div class="muted small">{{ $t('你的设备要由群里的群主或管理员加进来（加密要求如此）。他们有人在线时会自动完成，不用再操作。') }}</div>
    </li>
  </ul>
  <ul v-if="ui.roomInvites.length" id="roomInvites" class="invites">
    <li v-for="i in ui.roomInvites" :key="i.room" :data-room="i.room">
      <div class="row text"><UsersRound :size="16" /><span class="grow"><T msg="{s1} 邀请你加入一个 {n} 人的群" :p="{ n: i.memberCount }"><template #s1><code>{{ i.by }}</code></template></T></span></div>
      <div class="muted small">{{ $t('群名加入后才能看到。同意之前，你不会被加进去。') }}</div>
      <div class="row buttons">
        <button class="primary small accept" :disabled="busy === i.room" @click="answer(i.room, true)"><Check :size="14" />{{ $t('加入') }}</button>
        <button class="small decline" :disabled="busy === i.room" @click="answer(i.room, false)"><X :size="14" />{{ $t('拒绝') }}</button>
      </div>
    </li>
  </ul>
</template>

<style scoped>
.invites { list-style: none; margin: 0; padding: .4rem .6rem; display: flex; flex-direction: column; gap: .4rem; }
.invites li { border: 1px solid var(--line); border-radius: 12px; padding: .6rem .7rem; }
.text { gap: .4rem; align-items: flex-start; }
.text svg { margin-top: .15rem; flex: none; }
code { word-break: break-all; }
.buttons { gap: .4rem; margin-top: .45rem; }
.buttons button { display: inline-flex; align-items: center; gap: .25rem; }
</style>
