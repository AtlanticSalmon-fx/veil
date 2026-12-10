<script lang="ts">
// A translated sentence with markup inside it:
//   <T msg="已阅读{s1}并同意" :p="{ n }"><template #s1><a href="…">{{ $t("条款") }}</a></template></T>
// {name} is filled from p; a {name} that matches a slot is replaced by that slot,
// so the translation can move it to wherever the other language puts it.
import { defineComponent, type VNodeChild } from "vue";
import { $t } from "./index.js";
import type { Params } from "../../src/shared/i18n/index.js";

export default defineComponent({
  props: { msg: { type: String, required: true }, p: { type: Object as () => Params, default: undefined } },
  setup(props, { slots }) {
    return () => {
      const out: VNodeChild[] = [];
      for (const part of $t(props.msg, props.p).split(/(\{\w+\})/)) {
        const slot = /^\{(\w+)\}$/.exec(part)?.[1];
        if (slot && slots[slot]) out.push(slots[slot]!());
        else if (part) out.push(part);
      }
      return out;
    };
  },
});
</script>
