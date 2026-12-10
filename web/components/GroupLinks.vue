<script setup lang="ts">
// Invite links for a group (owner and admins): a link and its QR code.
// Whoever opens or scans it joins this group, registering first if needed.
import { computed, onMounted, ref } from "vue";
import { renderSVG } from "uqr";
import { createGroupLink, groupLinksOf, guard, nameOf, revokeGroupLink, room, toast, type GroupLink } from "../session.js";
import { Copy, Link, QrCode, Trash2 } from "@lucide/vue";
import { $t, locale } from "../i18n/index.js";

const props = defineProps<{ id: string }>();
const busy = ref(false);
const days = ref(7);
/** The link just made. Its code is not kept anywhere: only shown now. */
const fresh = ref<{ id: string; url: string; expiresAt: number; maxUses: number } | null>(null);
const list = ref<GroupLink[]>([]);
const qr = computed(() => (fresh.value ? renderSVG(fresh.value.url, { border: 2 }) : ""));
const load = () => groupLinksOf(props.id).then((l) => (list.value = l), () => {});
onMounted(load);

const run = (fn: () => Promise<unknown>) =>
  guard(async () => {
    busy.value = true;
    try {
      await fn();
    } finally {
      busy.value = false;
    }
  })();
const make = () =>
  run(async () => {
    fresh.value = await createGroupLink(props.id, days.value);
    await load();
  });
const revoke = (id: string) =>
  run(async () => {
    await revokeGroupLink(props.id, id);
    if (fresh.value?.id === id) fresh.value = null;
    await load();
    toast($t("已撤销，这个链接不能再用来进群"));
  });
const copy = guard(async () => {
  await navigator.clipboard.writeText(fresh.value!.url);
  toast($t("已复制邀请链接"));
});
const until = (ts: number) => new Date(ts).toLocaleString(locale(), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const who = (u: string) => {
  const c = room(props.id)?.client;
  return c ? (u === c.name ? $t("你") : nameOf(c, u)) : u;
};
</script>

<template>
  <div id="groupLinks" class="section small">
    <div class="row">
      <Link :size="16" class="sec-ico" />
      <b class="grow">{{ $t('邀请链接和二维码') }}</b>
    </div>
    <p class="muted">
      {{ $t('把链接发给对方，或让对方扫二维码：打开后注册（或登录）就直接进群，不用再互相发 ID、等同意。拿到链接的人都能进群，只发给你想邀请的人。') }}
    </p>
    <div class="row make">
      <select id="linkDays" v-model.number="days" :disabled="busy" :title="$t('链接多久后失效')">
        <option :value="1">{{ $t('1 天内有效') }}</option>
        <option :value="7">{{ $t('7 天内有效') }}</option>
        <option :value="30">{{ $t('30 天内有效') }}</option>
      </select>
      <button id="makeGroupLink" class="primary ico-btn" :disabled="busy" @click="make"><QrCode :size="15" />{{ $t('生成') }}</button>
    </div>
    <div v-if="fresh" id="freshGroupLink" class="fresh">
      <div class="qr" v-html="qr"></div>
      <code id="groupLinkUrl">{{ fresh.url }}</code>
      <div class="row">
        <button id="copyGroupLink" class="small ico-btn" @click="copy"><Copy :size="14" />{{ $t('复制链接') }}</button>
        <span class="muted grow note">{{ $t('{until} 前有效，最多 {maxUses} 人', { until: until(fresh.expiresAt), maxUses: fresh.maxUses }) }}</span>
      </div>
      <p class="muted">{{ $t('对方的设备要由群里在线的群主或管理员加进来（加密要求如此）：你开着 Veil 时，对方通常一两秒就能进群。新成员看不到进群之前的消息。链接和二维码只显示这一次。') }}</p>
    </div>
    <ul v-if="list.length" id="groupLinkList" class="links">
      <li v-for="l in list" :key="l.id" class="row" :data-link="l.id">
        <span class="grow muted">{{ $t('{who} 生成 · {until} 到期 · 已用 {uses}/{maxUses}', { who: who(l.createdBy), until: until(l.expiresAt), uses: l.uses, maxUses: l.maxUses }) }}</span>
        <button class="icon-btn revoke" :title="$t('撤销这个链接')" :disabled="busy" @click="revoke(l.id)"><Trash2 :size="15" /><span class="sr-only">{{ $t('撤销') }}</span></button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.section { padding-top: .5rem; margin-top: .2rem; }
.section p { margin: .4rem 0 .6rem; }
.section b { font-size: 14px; }
.row { gap: .45rem; }
.sec-ico { color: var(--muted); }
.make select { flex: 1; min-width: 0; }
.fresh { margin-top: .7rem; padding: .8rem; border: 1px solid var(--line); border-radius: 14px; background: var(--panel); }
.qr { width: 184px; margin: 0 auto .6rem; background: #fff; border-radius: 12px; padding: 4px; }
.qr :deep(svg) { width: 100%; height: auto; display: block; }
code { display: block; word-break: break-all; background: var(--side-hover); border-radius: 10px; padding: .45rem .65rem; margin-bottom: .5rem; font-size: 12px; }
.note { font-size: 12px; text-align: right; }
.links { list-style: none; padding: 0; margin: .5rem 0 0; }
.links li { padding: .15rem 0; font-size: 12.5px; }
</style>
