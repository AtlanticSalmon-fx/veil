<script setup lang="ts">
// A poll inside its message bubble (shared/poll.ts): the question, each
// option with how many picked it, and my own choice marked. A tap votes
// (or, on my current choice, takes the vote back). Who picked what is a tap
// on "谁投了" away: votes are not anonymous.
import { computed, ref } from "vue";
import { Check, Vote } from "@lucide/vue";
import type { VeilClient, ChatMessage } from "../../src/client/veil.js";
import { tally } from "../../src/shared/poll.js";
import { guard, nameOf, ui } from "../session.js";
import { $t, listJoin } from "../i18n/index.js";

const props = defineProps<{ client: VeilClient; m: ChatMessage; canSend: boolean }>();

// Messages are not reactive (votes change the same object): a copy on each change, so what depends on it is worked out again.
const poll = computed(() => (void ui.tick, { ...props.m.poll! }));
const me = computed(() => ui.me?.name ?? "");
const mine = computed(() => (poll.value.votes && Object.hasOwn(poll.value.votes, me.value) ? poll.value.votes[me.value] : []));
const t = computed(() => tally(poll.value));
const most = computed(() => Math.max(1, ...t.value.counts));
const closed = computed(() => !!poll.value.closed);
const showWho = ref(false);
const busy = ref(false);
const voters = (i: number) => Object.entries(poll.value.votes ?? {}).filter(([, c]) => c.includes(i)).map(([u]) => (u === me.value ? $t("你") : nameOf(props.client, u)));
const pct = (n: number) => (t.value.voters ? Math.round((n / t.value.voters) * 100) : 0);

const pick = guard(async (i: number) => {
  if (closed.value || !props.canSend || busy.value) return;
  const now = mine.value;
  const next = poll.value.multi ? (now.includes(i) ? now.filter((x) => x !== i) : [...now, i]) : now.includes(i) ? [] : [i];
  busy.value = true;
  try {
    await props.client.vote(props.m.id, next);
  } finally {
    busy.value = false;
  }
});
const end = guard(async () => {
  await props.client.endPoll(props.m.id);
});
</script>

<template>
  <div class="poll" :data-poll="m.id">
    <div class="q"><Vote :size="15" class="ico" /><b>{{ poll.q }}</b></div>
    <ul class="opts" role="list">
      <li v-for="(o, i) in poll.opts" :key="i">
        <button
          type="button"
          class="opt"
          :class="{ on: mine.includes(i), lead: t.counts[i] === most && t.counts[i] > 0 }"
          :data-opt="i"
          :aria-pressed="mine.includes(i)"
          :disabled="closed || !canSend || busy"
          :title="voters(i).length ? listJoin(voters(i)) : undefined"
          @click.stop="pick(i)"
        >
          <span class="bar" :style="{ width: (t.counts[i] / most) * 100 + '%' }"></span>
          <span class="mark" :class="{ multi: poll.multi }"><Check v-if="mine.includes(i)" :size="12" /></span>
          <span class="label">{{ o }}</span>
          <span class="n">{{ t.counts[i] }}<span class="pct">{{ pct(t.counts[i]) }}%</span></span>
        </button>
        <div v-if="showWho && voters(i).length" class="who small">{{ listJoin(voters(i)) }}</div>
      </li>
    </ul>
    <div class="foot small">
      <span>{{ $t('{n} 人参与', { n: t.voters }) }} · {{ poll.multi ? $t('多选') : $t('单选') }}<template v-if="closed"> · <b class="ended">{{ $t('已结束') }}</b></template></span>
      <button v-if="t.voters" type="button" class="link who-btn" @click.stop="showWho = !showWho">{{ showWho ? $t('收起') : $t('谁投了') }}</button>
      <button v-if="canSend && client.canEndPoll(m)" type="button" class="link end-btn" @click.stop="end">{{ $t('结束投票') }}</button>
    </div>
  </div>
</template>

<style scoped>
.poll { display: flex; flex-direction: column; gap: .45rem; min-width: min(280px, 62vw); white-space: normal; padding: .15rem 0 .1rem; }
.q { display: flex; gap: .4rem; align-items: flex-start; line-height: 1.45; }
.q .ico { flex: none; margin-top: 3px; opacity: .8; }
.q b { font-weight: 600; word-break: break-word; }
.opts { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .3rem; }
.opt {
  position: relative; overflow: hidden; display: flex; align-items: center; gap: .5rem; width: 100%; min-height: 36px;
  padding: .3rem .65rem; border: 1px solid var(--line); border-radius: 12px; background: var(--raised); color: var(--text);
  font-size: 14px; font-weight: 400; text-align: left; box-shadow: none; cursor: pointer;
}
.opt:disabled { cursor: default; opacity: 1; }
.opt:not(:disabled):hover { border-color: var(--line-strong); }
.opt.on { border-color: var(--accent); }
.bar { position: absolute; inset: 0 auto 0 0; background: var(--accent-soft); transition: width .2s; pointer-events: none; }
.opt > :not(.bar) { position: relative; }
.mark { flex: none; display: inline-grid; place-items: center; width: 16px; height: 16px; border: 1.5px solid var(--line-strong); border-radius: 50%; color: var(--on-accent); }
.mark.multi { border-radius: 4px; }
.opt.on .mark { background: var(--fill); border-color: var(--fill); }
.label { flex: 1; min-width: 0; word-break: break-word; line-height: 1.4; }
.n { flex: none; font-variant-numeric: tabular-nums; font-weight: 600; }
.pct { margin-left: .35rem; font-weight: 400; font-size: 12px; color: var(--muted); }
.who { margin: .15rem .65rem 0; color: var(--muted); }
.foot { display: flex; flex-wrap: wrap; align-items: baseline; gap: .2rem .7rem; opacity: .85; }
.foot > span { flex: 1; }
.ended { font-weight: 600; }
.foot .link { font-size: 12.5px; }
@media (pointer: coarse) {
  .opt { min-height: 44px; }
  .foot .link { min-height: 32px; }
}
</style>
