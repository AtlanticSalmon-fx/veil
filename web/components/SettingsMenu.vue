<script setup lang="ts">
// Phones: the row of icons at the bottom of the room list becomes this list,
// opened from the avatar, where every entry has its name. Signing out is the
// last line, away from the rest, so it is not hit by accident.
import { Bell, BellOff, Bot, LogOut, MonitorSmartphone, ShieldCheck, Smartphone, UserRound } from "@lucide/vue";
import { ui } from "../session.js";
import { inApp } from "../app.js";
import Avatar from "./Avatar.vue";
import { $t } from "../i18n/index.js";

defineProps<{ notifyOn: boolean; waitingDevices: number }>();
const emit = defineEmits<{ pick: [key: "profile" | "devices" | "notify" | "ai" | "admin" | "app" | "logout"]; close: [] }>();
</script>

<template>
  <div class="overlay" @click.self="emit('close')" @keydown.esc="emit('close')">
    <section id="settingsMenu" class="dialog" role="dialog" :aria-label="$t('设置')">
      <div class="about">
        <Avatar :id="ui.me?.name ?? ''" :name="ui.displayName || ui.me?.name || ''" :img="ui.avatar" :size="40" />
        <span class="grow"><b>{{ ui.displayName || ui.me?.name }}</b><span v-if="ui.displayName" class="id">{{ ui.me?.name }}</span></span>
      </div>
      <ul class="list">
        <li><button type="button" id="menuProfile" class="item" @click="emit('pick', 'profile')"><UserRound />{{ $t('个人资料') }}</button></li>
        <li><button type="button" id="menuDevices" class="item" @click="emit('pick', 'devices')"><MonitorSmartphone /><span class="grow">{{ $t('我的设备') }}</span><span v-if="waitingDevices" class="count">{{ waitingDevices }}</span></button></li>
        <li><button type="button" id="menuNotify" class="item" @click="emit('pick', 'notify')"><Bell v-if="notifyOn" /><BellOff v-else /><span class="grow">{{ $t('通知') }}</span><span class="state">{{ notifyOn ? $t('已打开') : $t('没打开') }}</span></button></li>
        <li><button type="button" id="menuAi" class="item" @click="emit('pick', 'ai')"><Bot />{{ $t('AI 设置') }}</button></li>
        <li v-if="inApp"><button type="button" id="menuApp" class="item" @click="emit('pick', 'app')"><Smartphone />{{ $t('App 设置') }}</button></li>
        <li v-if="ui.me?.admin"><button type="button" id="menuAdmin" class="item" @click="emit('pick', 'admin')"><ShieldCheck /><span class="grow">{{ $t('管理') }}</span><span v-if="ui.me?.reports" class="count" :title="$t('{n} 条举报待处理', { n: ui.me.reports })">{{ ui.me.reports }}</span></button></li>
      </ul>
      <ul class="list">
        <li><button type="button" id="menuLogout" class="item danger" @click="emit('pick', 'logout')"><LogOut />{{ $t('退出登录') }}</button></li>
      </ul>
      <button type="button" id="menuCancel" class="cancel" @click="emit('close')">{{ $t('取消') }}</button>
    </section>
  </div>
</template>

<style scoped>
.dialog { gap: .6rem; padding: 1rem .8rem 1rem; max-width: 380px; }
.about { display: flex; align-items: center; gap: .7rem; padding: 0 .45rem .2rem; min-width: 0; }
.about .grow { display: flex; flex-direction: column; line-height: 1.35; }
.about b, .about .id { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.about b { font-weight: 600; font-size: 16px; }
.about .id { font-family: var(--mono); font-size: 12px; color: var(--muted); }
.list { list-style: none; margin: 0; padding: 0; background: var(--raised); border: 1px solid var(--glass-line); border-radius: 18px; overflow: hidden; }
.list li + li { border-top: 1px solid var(--line); }
.item { display: flex; align-items: center; gap: .8rem; width: 100%; min-height: 50px; padding: 0 1rem; border: 0; border-radius: 0; background: none; box-shadow: none; color: var(--text); font-size: 16px; font-weight: 400; text-align: left; cursor: pointer; }
.item:hover, .item:active { background: var(--side-hover); }
.item svg { width: 20px; height: 20px; flex: none; color: var(--muted); }
.item .state { color: var(--muted); font-size: 14px; }
.item.danger, .item.danger svg { color: var(--danger); }
.cancel { min-height: 48px; border-radius: 18px; font-size: 16px; font-weight: 600; background: var(--raised); border: 1px solid var(--glass-line); box-shadow: none; }
</style>
