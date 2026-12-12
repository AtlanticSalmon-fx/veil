<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { anyAvatarOf, avatarOf, setRoomAvatar, dmPeer, guard, isBlocked, setBlocked, invitedText, nameOf, recheckKeys, room, roomInvitesOf, startDm, toast, trustOf, ui } from "../session.js";
import GroupLinks from "./GroupLinks.vue";
import HooksSection from "./HooksSection.vue";
import ReportDialog from "./ReportDialog.vue";
import { parseInvite } from "../../src/shared/ids.js";
import { EDIT_WINDOW_CHOICES, TIMER_CHOICES, editWindowText, timerText, type Role } from "../../src/client/veil.js";
import AiSettings from "./AiSettings.vue";
import Avatar from "./Avatar.vue";
import AvatarPicker from "./AvatarPicker.vue";
import { Bot, ChevronRight, Clock, Fingerprint, Image as ImageIcon, Megaphone, MessageCircle, PenLine, ShieldAlert, ShieldCheck, Timer, TriangleAlert, Undo2, UserPlus, X } from "@lucide/vue";
import SettingSection from "./SettingSection.vue";
import { $t, listJoin } from "../i18n/index.js";
import { isPhone, phone } from "../layout.js";
import T from "../i18n/T.vue";

const props = defineProps<{ id: string }>();
const emit = defineEmits<{ close: []; notice: [] }>();
const c = computed(() => (void ui.tick, room(props.id)?.client));
/** A one-to-one chat: nobody to add, nothing to rename. */
const dm = computed(() => (void ui.tick, dmPeer(room(props.id))));
/** Open the one-to-one chat with a member (the existing one, if there is one). */
const message = (u: string) =>
  busyRun(async () => {
    await startDm(u);
    // On a phone the panel covers the chat: get out of the way.
    if (isPhone()) emit("close");
  });
const saveGroupAvatar = async (picture: { bytes: Uint8Array; mime: string } | null) => {
  await setRoomAvatar(props.id, picture);
  toast(picture ? $t("群头像已更换") : $t("已去掉群头像"));
};
const addName = ref("");
// Phones: settings fold to one row each, one open at a time; the invite box too.
const open = ref("");
const fold = (k: string) => (open.value = open.value === k ? "" : k);

const newName = ref("");
const busy = ref(false);

// Block and report (session/blocks.ts).
const reporting = ref<{ user: string; name: string } | null>(null);
const toggleBlock = (u: string, name: string) =>
  busyRun(async () => {
    const on = !isBlocked(u);
    await setBlocked(u, on);
    toast(on ? $t("已屏蔽 {name}：TA 的消息不再显示，也不能再私聊你", { name }) : $t("已解除屏蔽 {name}", { name }));
  });

const roleLabel = (r: Role) => (r === "owner" ? $t("群主") : r === "admin" ? $t("管理员") : "");
const members = computed(() => {
  void ui.tick;
  const cl = c.value;
  if (!cl) return [];
  const order: Record<string, number> = { owner: 0, admin: 1, member: 2 };
  return cl.members
    .map((u) => ({ user: u, name: nameOf(cl, u), role: (cl.roles.get(u) ?? "member") as Role, devices: cl.deviceCount(u), trust: trustOf(u) }))
    .sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name));
});
// A group with nobody else in it yet: inviting is what comes next.
const inviteOpen = ref(members.value.length <= 1);
const myRole = computed(() => (void ui.tick, c.value?.role));
/** Invited, not in the group yet (they have to accept first). */
const invited = ref<{ user: string; status: "pending" | "accepted" }[]>([]);
const loadInvited = () =>
  roomInvitesOf(props.id).then(
    (l) => (invited.value = l.filter((i) => !c.value?.members.includes(i.user))),
    () => {},
  );
onMounted(loadInvited);
// Ask the directory again for everyone here: a server that answers
// differently now than when we first looked someone up gets flagged.
onMounted(() => c.value && recheckKeys(c.value.members));
const verify = (u: string) => (ui.verify = { user: u });
const changed = computed(() => members.value.filter((m) => m.trust === "changed"));
const unverified = computed(() => members.value.filter((m) => m.trust === "unverified" && m.user !== ui.me?.name).length);
watch(() => c.value?.members.length, loadInvited);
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
    if (!addName.value.trim()) return;
    const u = parseInvite(addName.value);
    if (!u) throw new Error($t("这不是一个 Veil ID 或邀请链接"));
    const r = await c.value!.invite(u);
    addName.value = "";
    toast(invitedText(u, r));
    loadInvited();
  });
const remove = (u: string) => {
  if (!confirmRemove.value || confirmRemove.value !== u) {
    confirmRemove.value = u;
    return;
  }
  confirmRemove.value = "";
  busyRun(async () => {
    await c.value!.remove(u);
    // Whoever left still knows the keys of the webhooks added before.
    if (c.value!.hookList.length) hooksStale.value = nameOf(c.value!, u);
  });
};
/** Someone was just removed while the group has webhooks: say what that means, once. */
const hooksStale = ref("");
const confirmRemove = ref("");
const setRole = (u: string, r: "admin" | "member") => busyRun(() => c.value!.setRole(u, r));
const aiOn = computed(() => (void ui.tick, !!c.value?.aiEnabled));
const team = computed(() => (void ui.tick, c.value?.teamAi));
const editTeam = ref(false);
const toggleAi = () =>
  busyRun(async () => {
    const on = !aiOn.value;
    await c.value!.setAiEnabled(on);
    toast(on ? $t("已开启本群的 @AI") : $t("已关闭本群的 @AI"));
  });

// How long the server keeps this room's messages (ciphertext) and attachments.
const retention = computed(() => (void ui.tick, c.value?.retention));
const daysText = (d: number) => (d === 0 ? $t("永久") : d % 365 === 0 ? $t("{n} 年", { n: d / 365 }) : $t("{n} 天", { n: d }));
const retentionChoices = computed(() => {
  const r = retention.value;
  if (!r) return [];
  const opts: { value: string; label: string }[] = [{ value: "", label: $t("服务器默认（{days}）", { days: daysText(r.server) }) }];
  for (const d of [1, 7, 30, 90, 365]) if (r.server === 0 || d < r.server) opts.push({ value: String(d), label: daysText(d) });
  return opts;
});
const setRetention = (ev: Event) =>
  busyRun(async () => {
    const v = (ev.target as HTMLSelectElement).value;
    const days = v ? Number(v) : null;
    await c.value!.setRetention(days);
    toast($t("服务器上的消息改为保留 {days}", { days: daysText(days ?? retention.value!.server) }));
  });

// Disappearing messages: owner and admins set it for everyone.
const timer = computed(() => (void ui.tick, c.value?.timer ?? 0));
const timerChoices = computed(() => {
  const opts = TIMER_CHOICES.map((s) => ({ value: s, label: s ? timerText(s) : $t("关闭@@定时") }));
  if (!TIMER_CHOICES.includes(timer.value)) opts.push({ value: timer.value, label: timerText(timer.value) });
  return opts;
});
const setTimer = (ev: Event) =>
  busyRun(async () => {
    const s = Number((ev.target as HTMLSelectElement).value);
    await c.value!.setTimer(s);
    toast(s ? $t("新消息将在送达 {timer}后消失", { timer: timerText(s) }) : $t("已关闭消息定时消失"));
  });

// How long members may edit or recall their own messages: the owner's setting.
const editWindow = computed(() => (void ui.tick, c.value?.editWindow ?? 0));
const editWindowChoices = computed(() => {
  const opts = EDIT_WINDOW_CHOICES.map((s) => ({ value: s, label: editWindowText(s) }));
  if (!EDIT_WINDOW_CHOICES.includes(editWindow.value)) opts.push({ value: editWindow.value, label: editWindowText(editWindow.value) });
  return opts;
});
const setEditWindow = (ev: Event) =>
  busyRun(async () => {
    const s = Number((ev.target as HTMLSelectElement).value);
    await c.value!.setEditWindow(s);
    toast(s ? $t("消息发出 {limit}内可以撤回和编辑", { limit: editWindowText(s) }) : $t("撤回和编辑不再限时"));
  });
const hasNotice = computed(() => (void ui.tick, !!c.value?.notice?.text));

const rename = () =>
  busyRun(async () => {
    const n = newName.value.trim();
    if (!n) return;
    await c.value!.rename(n);
    newName.value = "";
  });
const rotate = () => busyRun(async () => (await c.value!.rotate(), toast($t("已更新你的密钥"))));
</script>

<template>
  <aside v-if="c" id="membersPanel" class="panel glass">
    <header class="row">
      <b class="grow heading">{{ dm ? $t('聊天设置') : $t('成员') }}<span v-if="!dm" class="muted n">{{ members.length }}</span></b>
      <button class="icon-btn" :title="$t('关闭')" @click="$emit('close')"><X /><span class="sr-only">{{ $t('关闭') }}</span></button>
    </header>

    <template v-if="c.canManage && active && !dm">
      <button v-if="phone" id="inviteToggle" type="button" class="row invite-head" :aria-expanded="inviteOpen" @click="inviteOpen = !inviteOpen">
        <UserPlus :size="17" /><b class="grow">{{ $t('邀请成员') }}</b><ChevronRight class="chev" :class="{ on: inviteOpen }" :size="16" />
      </button>
      <div v-show="!phone || inviteOpen" id="inviteBox">
        <GroupLinks :id="id" />
        <div class="label by-id">{{ $t('或者按 ID 邀请') }}</div>
        <form class="row add" @submit.prevent="add">
          <input id="addName" v-model="addName" class="grow" :placeholder="$t('对方的 ID 或邀请链接')" autocomplete="off" />
          <button id="add" class="primary" :disabled="busy || !addName.trim()">{{ $t('邀请') }}</button>
        </form>
        <p class="muted small hint">{{ $t('对方在「个人资料」里能找到自己的 ID 和邀请链接。TA 需要至少登录过一次 Veil，所有设备会一起加入。新成员看不到入群之前的消息。除非对方设了「允许直接拉我进群」，要等 TA 同意才会加入。') }}</p>
      </div>
    </template>
    <ul v-if="invited.length" id="invited" class="members">
      <li v-for="i in invited" :key="i.user" :data-user="i.user" class="row">
        <Avatar :id="i.user" :name="i.user" :img="anyAvatarOf(i.user)" :size="34" />
        <span class="grow who muted">{{ i.user }}</span>
        <span class="muted small">{{ i.status === "accepted" ? $t('已同意，正在加入') : $t('等待对方同意') }}</span>
      </li>
    </ul>

    <div v-if="changed.length" id="keyChangedNotice" class="key-alert small">
      <ShieldAlert :size="16" />
      <span><b>{{ $t('{names} 的身份密钥出现了另一个版本。', { names: listJoin(changed.map((m) => m.name)) }) }}</b>{{ $t('账号的身份密钥不会变，这可能是服务器在冒充。点名字旁边的「安全码」了解详情。') }}</span>
    </div>

    <ul id="members" class="members">
      <li v-for="m in members" :key="m.user" :data-user="m.user" class="row">
        <Avatar :id="m.user" :name="m.name" :img="avatarOf(c, m.user)" :size="34" />
        <span class="grow who">
          <span class="member-name" :class="{ 'is-id': m.name === m.user }">{{ m.name }}</span><span v-if="m.user === ui.me?.name" class="muted">{{ $t('（我）') }}</span>
          <ShieldCheck v-if="m.trust === 'verified'" class="trust-ico ok" :size="14" :aria-label="$t('已核对安全码')" />
          <ShieldAlert v-else-if="m.trust === 'changed'" class="trust-ico bad" :size="14" :aria-label="$t('身份密钥异常')" />
          <span v-if="isBlocked(m.user)" class="badge blocked-badge">{{ $t('已屏蔽') }}</span>
          <span v-if="m.devices > 1" class="muted small devices" :title="$t('{devices} 台设备都在群里，各有各的密钥', { devices: m.devices })"> {{ $t('· {devices} 台设备', { devices: m.devices }) }}</span>
          <div v-if="m.name !== m.user" class="muted small member-id">ID {{ m.user }}</div>
        </span>
        <span v-if="roleLabel(m.role)" class="badge">{{ roleLabel(m.role) }}</span>
        <span class="actions">
          <button v-if="m.user !== ui.me?.name && !dm" class="link small ico-link dm" :disabled="busy" :title="$t('和 TA 一对一聊天（同样端到端加密）')" @click="message(m.user)"><MessageCircle :size="13" />{{ $t('发消息') }}</button>
          <button
            v-if="m.user !== ui.me?.name"
            class="link small verify"
            :class="{ danger: m.trust === 'changed' }"
            @click="verify(m.user)"
          >{{ m.trust === "verified" ? $t('安全码（已验证）') : $t('安全码') }}</button>
          <button
            v-if="myRole === 'owner' && m.role !== 'owner' && active && !dm"
            class="link small"
            :disabled="busy"
            @click="setRole(m.user, m.role === 'admin' ? 'member' : 'admin')"
          >{{ m.role === "admin" ? $t('取消管理员') : $t('设为管理员') }}</button>
          <button v-if="m.user !== ui.me?.name" class="link small block-btn" :class="{ danger: !isBlocked(m.user) }" :disabled="busy" :title="isBlocked(m.user) ? '' : $t('不再显示 TA 的消息，TA 也不能再私聊你或邀请你进群。TA 不会收到通知。')" @click="toggleBlock(m.user, m.name)">{{ isBlocked(m.user) ? $t('解除屏蔽') : $t('屏蔽') }}</button>
          <button v-if="m.user !== ui.me?.name" class="link small danger report-btn" :disabled="busy" @click="reporting = { user: m.user, name: m.name }">{{ $t('举报') }}</button>
          <button v-if="canRemove(m.user, m.role) && active && !dm" class="link small danger remove" :disabled="busy" @click="remove(m.user)">
            {{ confirmRemove === m.user ? $t('确认移出') : $t('移出') }}
          </button>
        </span>
      </li>
    </ul>

    <div v-if="hooksStale" id="hooksStale" class="key-alert stale small">
      <TriangleAlert :size="16" />
      <span>{{ $t('{name} 仍然知道本群 Webhook 的密钥。如果不想让 TA 读到之后的通知，请在下面的「Webhook」里删除后重新添加，并把新的配置串交给发送方。', { name: hooksStale }) }} <button class="link small" @click="hooksStale = ''">{{ $t('知道了') }}</button></span>
    </div>

    <div v-if="phone && c.state && !dm" class="settings-title muted small">{{ $t('群设置') }}</div>
    <SettingSection v-if="c.state && !dm && (c.groupAvatar || (c.canManage && active))" id="groupAvatarSection" :icon="ImageIcon" :title="$t('群头像')" :open="open === 'avatar'" @toggle="fold('avatar')">
      <template v-if="phone" #value><Avatar :id="id" :name="c.groupName || $t('群')" :img="c.groupAvatar" :size="24" square /></template>
      <p class="muted">{{ $t('加密，只有成员能看到。') }}</p>
      <AvatarPicker :id="id" :name="c.groupName || $t('群')" :img="c.groupAvatar" square :editable="c.canManage && active" prefix="groupAvatar" :save="saveGroupAvatar">
        <span v-if="!(c.canManage && active)" class="muted small">{{ $t('群主和管理员可以更换') }}</span>
      </AvatarPicker>
    </SettingSection>

    <SettingSection v-if="active && !dm" id="renameSection" :icon="PenLine" :title="$t('群名')" :open="open === 'name'" @toggle="fold('name')">
      <template v-if="phone" #value><span class="value">{{ c.groupName || $t('未命名') }}</span></template>
      <p class="muted">{{ $t('加密，只有成员能看到。') }}</p>
      <form class="row" @submit.prevent="rename">
        <input id="renameInput" v-model="newName" class="grow" :placeholder="c.groupName || $t('未命名')" maxlength="100" />
        <button :disabled="busy || !newName.trim()">{{ $t('改名') }}</button>
      </form>
    </SettingSection>

    <div v-if="c.state && !dm && (hasNotice || (c.canManage && active))" id="noticeSection" class="section small">
      <div class="row">
        <Megaphone :size="16" class="sec-ico" />
        <b class="grow">{{ $t('群公告') }}</b>
        <button id="openNotice" class="small" @click="emit('notice')">{{ hasNotice ? $t('查看') : $t('发布') }}</button>
      </div>
      <p v-if="!phone" class="muted">{{ $t('显示在聊天顶部，和消息一样加密，新成员进群后也能看到。群主和管理员可以发布。') }}</p>
    </div>

    <SettingSection v-if="c.state" id="editWindowSection" :icon="Undo2" :title="$t('撤回和编辑')" :open="open === 'edit'" @toggle="fold('edit')">
      <template #value><span id="editWindowStatus" class="badge">{{ editWindow ? $t('{limit}内', { limit: editWindowText(editWindow) }) : $t('不限时') }}</span></template>
      <p class="muted">
        <T msg="消息发出后这段时间内，发的人可以撤回或编辑（编辑过的会标「已编辑」）。{s1}撤回只是让各台设备删掉原文：对方可能已经看过，改过的客户端也可以不删。"><template #s1><template v-if="!dm">{{ $t('群主和管理员可以随时撤回成员的消息；时限由群主设置。') }}</template></template></T>
      </p>
      <select v-if="myRole === 'owner' && active" id="editWindowSelect" :aria-label="$t('撤回和编辑')" :disabled="busy" :value="String(editWindow)" @change="setEditWindow">
        <option v-for="o in editWindowChoices" :key="o.value" :value="String(o.value)">{{ o.label }}</option>
      </select>
    </SettingSection>

    <SettingSection v-if="c.state" id="aiSection" :icon="Bot" title="@AI" :open="open === 'ai'" @toggle="fold('ai')">
      <template #value><span id="aiStatus" class="badge">{{ aiOn ? $t('已开启') : $t('已关闭') }}</span></template>
      <p class="muted">
        {{ $t('开启后，成员可以 @AI 提问：提问和他们勾选的消息会离开加密范围，交给 AI 处理（每次发出前都要提问者确认）。只有群主能开关。') }}
      </p>
      <button v-if="myRole === 'owner' && active" id="toggleAi" :disabled="busy" @click="toggleAi">{{ aiOn ? $t('关闭 @AI') : $t('开启 @AI') }}</button>
      <template v-if="aiOn">
        <p id="teamKeyStatus" class="muted">
          <template v-if="team">{{ $t('共享 Key：已由群主设置（{model}），大家直接 @AI 就行。', { model: team.model }) }}</template>
          <template v-else-if="ui.workersAi.available">{{ $t('共享 Key：没有。默认用本站自带的 Workers AI（提问会经过本站服务器），成员也可以填自己的 Key。') }}</template>
          <template v-else>{{ $t('共享 Key：没有。每个人要在左下角的 AI 设置（机器人图标）里填自己的 Key。') }}</template>
        </p>
        <button v-if="myRole === 'owner' && active" id="editTeamKey" @click="editTeam = true">{{ team ? $t('更换 / 移除共享 Key') : $t('设置共享 Key') }}</button>
      </template>
    </SettingSection>

    <SettingSection v-if="c.state" id="timerSection" :icon="Timer" :title="$t('消息定时消失')" :open="open === 'timer'" @toggle="fold('timer')">
      <template #value><span id="timerStatus" class="badge">{{ timerText(timer) }}</span></template>
      <p class="muted">
        {{ $t('开启后，新消息（包括附件和 AI 的回答）送达后到了时间，会从所有成员的所有设备上删除，服务器上的密文和附件也同时删除；已经消失的消息不会再同步到新设备。之前的消息不受影响。群主和管理员可以设置。') }}
      </p>
      <select v-if="c.canManage && active" id="timerSelect" :aria-label="$t('消息定时消失')" :disabled="busy" :value="String(timer)" @change="setTimer">
        <option v-for="o in timerChoices" :key="o.value" :value="String(o.value)">{{ o.label }}</option>
      </select>
      <p class="muted row privacy">
        <TriangleAlert :size="14" />
        <span>
          <b>{{ $t('防不住的：') }}</b>{{ $t('对方可以截图、拍照、复制文字或另存附件，改过的客户端也可以不删。这个功能是让记录不再默认留在各台设备上，不能保证对方没有留下。另外，服务器会知道这个群开了定时消失和时长（用来按时删除密文），但看不到内容。') }}
        </span>
      </p>
    </SettingSection>

    <HooksSection v-if="c.state && !dm" :id="id" :open="open === 'hooks'" :active="active" @toggle="fold('hooks')" />

    <SettingSection v-if="c.state && retention" id="retentionSection" :icon="Clock" :title="$t('服务器保留消息')" :open="open === 'retention'" @toggle="fold('retention')">
      <template #value><span id="retentionDays" class="badge">{{ daysText(retention.days) }}</span></template>
      <p class="muted">
        {{ $t('服务器上只有密文，过了这个时间连同附件一起删除。已经收到的设备上的记录不受影响；离线超过这个时间的设备会缺这段消息。') }}
      </p>
      <select v-if="myRole === 'owner' && active" id="retentionSelect" :aria-label="$t('服务器保留消息')" :disabled="busy" :value="retention.room === null ? '' : String(retention.room)" @change="setRetention">
        <option v-for="o in retentionChoices" :key="o.value" :value="o.value">{{ o.label }}</option>
      </select>
      <p class="muted row privacy"><ShieldCheck :size="14" /> {{ $t('消息匿名送达：服务器只知道发到了这个群，不记录是谁发的；长度按档位补齐。') }}</p>
    </SettingSection>
    <AiSettings v-if="editTeam" :team-room="id" @close="editTeam = false" />

    <SettingSection id="safetySection" :icon="ShieldCheck" :title="$t('安全码')" :open="open === 'safety'" @toggle="fold('safety')">
      <template #value><span v-if="members.length > 1" class="badge">{{ unverified ? $t('{unverified} 人未验证', { unverified }) : $t('全部已验证') }}</span></template>
      <p class="muted">
        {{ $t('第一次和某人通信时，对方的身份密钥只能由服务器告诉你。和对方核对安全码（点成员旁边的「安全码」），可以确认这把密钥真的是 TA 的，而不是服务器替换的。核对过的人名字旁边有盾牌标记；如果之后对方的密钥出现另一个版本，这里会提醒你。') }}
      </p>
    </SettingSection>

    <SettingSection v-if="c.state" id="fingerprintSection" :icon="Fingerprint" :title="$t('群指纹')" :open="open === 'fingerprint'" @toggle="fold('fingerprint')">
      <template #value><span class="muted">epoch {{ c.epoch }}</span></template>
      <p class="muted">{{ $t('所有成员应看到相同的值。') }}</p>
      <code id="fingerprint">{{ c.fingerprint }}</code>
      <button v-if="active" id="rotate" class="small" :disabled="busy" @click="rotate">{{ $t('更新我的密钥') }}</button>
    </SettingSection>
    <ReportDialog v-if="reporting" :user="reporting.user" :name="reporting.name" @close="reporting = null" />
  </aside>
</template>

<style scoped>
.panel { padding: .6rem 1.1rem 1.5rem; overflow-y: auto; min-height: 0; padding-top: calc(.6rem + env(safe-area-inset-top)); }
.panel > header { min-height: 42px; margin-right: -.45rem; }
.heading { font-size: 16px; }
.n { font-weight: 500; margin-left: .4rem; }
.add { margin: .4rem 0 .4rem; }
.by-id { margin-top: .9rem; }
.hint { margin: 0 0 .5rem; }
.members { list-style: none; padding: 0; margin: .4rem 0 0; }
.members li { padding: .4rem 0; gap: .6rem; flex-wrap: wrap; }
.who { min-width: 0; line-height: 1.35; }
.member-name { font-weight: 500; }
.member-name.is-id { font-family: var(--mono); font-size: 12px; word-break: break-all; }
.member-id { font-family: var(--mono); font-size: 11px; word-break: break-all; }
@media (max-width: 720px), (pointer: coarse) { .member-id { font-size: 12px; } }
.actions { display: flex; flex-basis: 100%; padding-left: 40px; margin-top: -.2rem; gap: .2rem; flex-wrap: wrap; }
.ico-link { display: inline-flex; align-items: center; gap: .2rem; }
.trust-ico { vertical-align: -2px; margin-left: .25rem; }
.trust-ico.ok { color: var(--ok); }
.trust-ico.bad { color: var(--danger); }
.key-alert { display: flex; gap: .5rem; align-items: flex-start; line-height: 1.5; padding: .55rem .7rem; border-radius: 12px; background: var(--danger-soft); margin: .5rem 0; }
.key-alert svg { flex: none; color: var(--danger); margin-top: 2px; }
.key-alert.stale { background: var(--warn-bg); color: var(--warn-text); }
.key-alert.stale svg { color: inherit; }
.actions:empty { display: none; }
.section { border-top: 1px solid var(--line); padding-top: .9rem; margin-top: .9rem; }
.section p { margin: .4rem 0 .6rem; }
.section form { margin-top: .4rem; }
.section .row { gap: .45rem; }
.section b { font-size: 14px; }
.label { font-size: 13px; font-weight: 600; }
.label .muted { font-weight: 400; }
.sec-ico { color: var(--muted); }
#fingerprint { display: block; word-break: break-all; background: var(--side-hover); border-radius: 10px; padding: .45rem .65rem; margin-bottom: .6rem; font-size: 12.5px; }
.privacy { align-items: flex-start; }
.privacy svg { flex: none; margin-top: 2px; }
select { width: 100%; }
@media (max-width: 720px), (max-height: 500px) and (pointer: coarse) {
  .panel { border: 0; border-radius: 0; }
  /* 设置项每项一行，点开才有说明和修改（SettingSection.vue） */
  .setting { margin-top: 0; padding-top: .45rem; padding-bottom: .45rem; }
  .setting.open { padding-bottom: .8rem; }
  .settings-title { margin: 1.2rem 0 .3rem; font-weight: 600; }
  .settings-title + .section, .settings-title + #noticeSection { border-top: 0; }
  #noticeSection { margin-top: 0; padding: .3rem 0; }
  #noticeSection .row { min-height: 48px; }
  .invite-head {
    width: 100%; min-height: 48px; margin: .2rem 0; padding: 0 .8rem; gap: .5rem; border-radius: 14px; border: 0;
    background: var(--accent-soft); color: var(--accent); box-shadow: none; text-align: left;
  }
  .invite-head b { font-size: 15px; }
  .invite-head .chev { transition: transform .15s; }
  .invite-head .chev.on { transform: rotate(90deg); }
  #inviteBox { padding-bottom: .4rem; }
  #inviteBox > :deep(#groupLinks) { border-top: 0; margin-top: .2rem; }
}
</style>
