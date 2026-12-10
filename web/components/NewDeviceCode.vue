<script setup lang="ts">
// The new device's half of comparing the safety code. The person confirms
// here too, not only on the approving device: this device was told the
// account's identity key by the server, and the code is the only way the
// person can vouch for it (formal/README.md, finding 1).
import { codesDiffer, codesMatch, guard, ui } from "../session.js";
import { $t } from "../i18n/index.js";

defineProps<{ codeId: string }>();
const differ = guard(codesDiffer);
</script>

<template>
  <div class="new-device-code">
    <div :id="codeId" class="code" :class="{ pending: !ui.linking.code }" :data-status="ui.linking.status">{{ ui.linking.code || '···· ····' }}</div>
    <template v-if="ui.linking.status === 'waiting'">
      <p class="small muted">{{ $t('另一台设备打开「我的设备」窗口后，两边会同时显示安全码。') }}</p>
    </template>
    <template v-else-if="ui.linking.status === 'compare'">
      <p class="small">{{ $t('和另一台设备上显示的一样吗？一样就在两边都确认：这里点「一致」，那边点「安全码一致，添加」。') }}</p>
      <div class="row">
        <button id="codeMatch" class="primary" @click="codesMatch">{{ $t('一致') }}</button>
        <button id="codeDiffer" class="danger" @click="differ">{{ $t('不一致') }}</button>
      </div>
    </template>
    <template v-else-if="ui.linking.status === 'confirmed'">
      <p class="small muted">{{ $t('等另一台设备点「安全码一致，添加」…') }}</p>
    </template>
  </div>
</template>

<style scoped>
.code { font-size: 32px; line-height: 1.3; margin: .4rem 0; font-variant-numeric: tabular-nums; }
.code.pending { color: var(--muted); }
.row { margin-bottom: .6rem; }
</style>
