<script lang="ts">
// A message's text, drawn with its formatting: bold, italic, code, lists,
// quotes, links, tables (src/shared/markdown.ts says what is recognised).
//
// The text was written by someone else. Nothing here turns it into HTML:
// the parser gives a tree of a few known kinds of node, and each becomes one
// element made with h(), its text set as text. There is no v-html and no
// innerHTML, so whatever is typed ("<img onerror=...>") shows as typed.
// Links only ever carry an address the parser has checked (http, https or
// mailto), open in a new tab without a referrer, and pictures are not
// loaded at all.
import { computed, defineComponent, h, shallowRef, type PropType, type VNodeChild } from "vue";
import { Check, Copy } from "@lucide/vue";
import { linkSite, parseMarkdown, type Block, type Inline, type Mentions } from "../../src/shared/markdown.js";
import { $t } from "../i18n/index.js";
import { toast } from "../session.js";
import type { Piece } from "../highlight.js";

/** The `user` of a mention that means everyone. */
const EVERYONE = "*";
/** Code longer than this is shown without colours (colouring it is not free). */
const HIGHLIGHT_MAX = 20_000;

// The highlighter arrives on its own, the first time a code block needs it.
const highlighter = shallowRef<((lang: string, code: string) => Piece[] | null) | null>(null);
let wanted = false;
function wantHighlighter() {
  if (wanted) return;
  wanted = true;
  import("../highlight.js").then((m) => (highlighter.value = m.highlight)).catch((e) => console.warn("highlighter", e));
}

/** Highlighted pieces as elements: spans with "hljs-..." classes, nothing else. */
function pieces(list: Piece[], depth = 0): VNodeChild[] {
  return list.map((p) => {
    if (p.type === "text") return (p as { value: string }).value;
    if (p.type !== "element" || depth > 20) return null;
    const el = p as { properties?: { className?: unknown }; children: Piece[] };
    const names = Array.isArray(el.properties?.className) ? el.properties.className.filter((c): c is string => typeof c === "string" && /^hljs-[a-z0-9_-]+$/.test(c)) : [];
    return h("span", { class: names }, pieces(el.children ?? [], depth + 1));
  });
}

export default defineComponent({
  name: "MessageText",
  props: {
    text: { type: String, required: true },
    /** Whom the message mentions (their "@name" is drawn as a mention). */
    mentions: { type: Array as PropType<Mentions>, default: undefined },
    /** My ID: a mention of me stands out. */
    me: { type: String, default: "" },
    /** I wrote this message (my own "@everyone" does not stand out). */
    mine: { type: Boolean, default: false },
    /** The text is still being written (an AI answer arriving): no code colours yet. */
    live: { type: Boolean, default: false },
    /**
     * An AI wrote this. What it writes can be steered by whoever wrote the
     * messages it was given, so a link with a label ("[the report](https://...)")
     * also shows the site it goes to: nothing is opened on the label's word alone.
     */
    hosts: { type: Boolean, default: false },
  },
  setup(props) {
    // (A new array with the same mentions is not a reason to parse again.)
    const who = computed(() => JSON.stringify(props.mentions ?? []));
    const doc = computed(() => parseMarkdown(props.text, JSON.parse(who.value) as Mentions));
    /** The code block whose "copied" tick is showing. */
    const copied = shallowRef(-1);

    async function copy(code: string, k: number, e: Event) {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(code);
        copied.value = k;
        setTimeout(() => copied.value === k && (copied.value = -1), 1600);
      } catch {
        toast($t("复制失败：浏览器没有允许"));
      }
    }

    const inline = (kids: Inline[]): VNodeChild[] =>
      kids.map((n) => {
        switch (n.t) {
          case "text":
            return n.text;
          case "bold":
            return h("strong", inline(n.kids));
          case "italic":
            return h("em", inline(n.kids));
          case "strike":
            return h("s", inline(n.kids));
          case "code":
            return h("code", { class: "md-code" }, n.text);
          case "link": {
            const a = h(
              "a",
              {
                class: "md-link",
                href: n.href,
                target: "_blank",
                rel: "noopener noreferrer",
                referrerpolicy: "no-referrer",
                // Where it really goes, whatever the text says.
                title: n.href,
                onClick: (e: Event) => e.stopPropagation(),
              },
              inline(n.kids),
            );
            return props.hosts && !n.bare ? [a, h("span", { class: "md-host" }, ` (${linkSite(n.href)})`)] : a;
          }
          case "at":
            return h(
              "span",
              {
                class: ["at", { me: n.user === props.me || (n.user === EVERYONE && !props.mine) }],
                title: n.user === EVERYONE ? $t("群里每个人") : $t("ID：{id}", { id: n.user }),
              },
              n.text,
            );
        }
      });

    let codeBlocks = 0;
    const blocks = (list: Block[]): VNodeChild[] =>
      list.map((b) => {
        switch (b.t) {
          case "p":
            return h("p", inline(b.kids));
          case "h":
            return h("p", { class: ["md-h", `md-h${b.level}`], role: "heading", "aria-level": b.level + 2 }, inline(b.kids));
          case "quote":
            return h("blockquote", blocks(b.kids));
          case "hr":
            return h("hr");
          case "list":
            return h(
              b.ordered ? "ol" : "ul",
              b.items.map((it) => h("li", b.ordered ? { value: it.n } : null, blocks(it.kids))),
            );
          case "table":
            return h("div", { class: "md-table", tabindex: 0, role: "group", "aria-label": $t("表格") }, [
              h("table", [
                h("thead", h("tr", b.head.map((c) => h("th", { scope: "col" }, inline(c))))),
                h("tbody", b.rows.map((r) => h("tr", r.map((c) => h("td", inline(c)))))),
              ]),
            ]);
          case "pre": {
            const k = codeBlocks++;
            let body: VNodeChild[] | string = b.text;
            if (b.lang && !props.live && b.text.length <= HIGHLIGHT_MAX) {
              const fn = highlighter.value;
              if (!fn) wantHighlighter();
              const out = fn?.(b.lang, b.text);
              if (out) body = pieces(out);
            }
            return h("div", { class: "md-pre" }, [
              h("div", { class: "md-pre-head" }, [
                h("span", { class: "md-lang" }, b.lang),
                h("button", { type: "button", class: "md-copy", title: $t("复制代码"), onClick: (e: Event) => copy(b.text, k, e) }, [
                  h(copied.value === k ? Check : Copy, { size: 13 }),
                  h("span", { class: "sr-only" }, copied.value === k ? $t("已复制") : $t("复制代码")),
                ]),
              ]),
              h("pre", { tabindex: 0 }, h("code", body)),
            ]);
          }
        }
      });

    return () => {
      const d = doc.value;
      // Most messages: one paragraph. It stays a run of text, as before formatting existed.
      if (d.length === 1 && d[0].t === "p") return h("span", { class: "text" }, inline(d[0].kids));
      codeBlocks = 0;
      return h("div", { class: "text md" }, blocks(d));
    };
  },
});
</script>

<style>
/* @提及（在气泡、话题、收藏里都一样） */
.text .at { color: var(--accent); font-weight: 600; }
.text .at.me { background: var(--accent-soft); border-radius: 6px; padding: 0 .2rem; margin: 0 -.05rem; }
.mine .text .at { color: inherit; }

.text strong { font-weight: 650; }
.text .md-link { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; text-decoration-thickness: 1px; word-break: break-all; }
.mine .text .md-link { color: inherit; }
.text .md-host { color: var(--muted); font-size: 0.85em; word-break: break-all; }
.text .md-code { font-family: var(--mono); font-size: .9em; padding: .08em .34em; border-radius: 6px; background: var(--code-inline); white-space: pre-wrap; }
.mine .text .md-code { background: rgba(10, 20, 70, .28); }

/* 多段内容：段落、列表、引用、代码块、表格 */
.text.md { display: flow-root; white-space: normal; min-width: 0; }
.text.md p { margin: 0; white-space: pre-wrap; }
.text.md .md-h { font-weight: 650; line-height: 1.35; }
.text.md .md-h1 { font-size: 1.2em; }
.text.md .md-h2 { font-size: 1.1em; }
.text.md ul, .text.md ol { margin: 0; padding-left: 1.5em; }
.text.md li + li { margin-top: .2em; }
.text.md li::marker { color: var(--muted); }
.mine .text.md li::marker { color: inherit; }
.text.md blockquote { margin: 0; padding: .05em 0 .05em .7em; border-left: 3px solid var(--line-strong); color: var(--muted); }
.mine .text.md blockquote { border-left-color: rgba(255, 255, 255, .6); color: inherit; }
.text.md * + :is(p, ul, ol, blockquote, .md-pre, .md-table) { margin-top: .5em; }
.text.md li > * + :is(p, ul, ol) { margin-top: .2em; }
.text.md hr { height: 1px; border: 0; background: var(--line-strong); margin: .6em 0; }
.mine .text.md * + :is(p, ul, ol, blockquote, .md-pre, .md-table) { margin-top: .5em; }
.text.md li > * + :is(p, ul, ol) { margin-top: .2em; }
.text.md hr { background: rgba(255, 255, 255, .45); }

/* 代码块：自己的底色和文字颜色，放在哪种气泡里都一样清楚 */
.md-pre { border: 1px solid var(--line); border-radius: 12px; background: var(--code-bg); color: var(--text); overflow: hidden; min-width: min(240px, 100%); }
.mine .md-pre { border-color: transparent; }
.md-pre-head { display: flex; align-items: center; justify-content: space-between; min-height: 26px; padding: 0 .3rem 0 .7rem; border-bottom: 1px solid var(--line); font-size: 11.5px; color: var(--muted); }
.md-lang { font-family: var(--mono); }
.md-copy { display: inline-grid; place-items: center; width: 24px; height: 24px; min-height: 0; padding: 0; border: 0; border-radius: 7px; background: none; box-shadow: none; color: var(--muted); cursor: pointer; }
.md-copy:hover { color: var(--accent); background: var(--side-hover); }
.md-pre pre { margin: 0; padding: .55rem .75rem .65rem; overflow-x: auto; font-family: var(--mono); font-size: 12.5px; line-height: 1.55; white-space: pre; tab-size: 2; -webkit-user-select: text; user-select: text; }
.md-pre pre:focus-visible { outline: none; box-shadow: inset var(--ring); }
.md-pre code { font-family: inherit; }

.md-table { overflow-x: auto; border: 1px solid var(--line); border-radius: 10px; background: var(--code-bg); color: var(--text); }
.md-table:focus-visible { outline: none; box-shadow: var(--ring); }
.md-table table { border-collapse: collapse; width: 100%; font-size: .93em; }
.md-table th, .md-table td { padding: .3rem .65rem; text-align: left; vertical-align: top; border-top: 1px solid var(--line); white-space: pre-wrap; }
.md-table thead th { border-top: 0; font-weight: 600; white-space: nowrap; }
.md-table th + th, .md-table td + td { border-left: 1px solid var(--line); }

/* 代码颜色：浅色和深色各一套，纯色 */
:root {
  --code-bg: #f8f9fd;
  --code-inline: rgba(20, 24, 50, .07);
  --hl-keyword: #7b2fbf;
  --hl-string: #0a6b4a;
  --hl-number: #a04a05;
  --hl-comment: #646a84;
  --hl-title: #1f4fcc;
  --hl-attr: #9a3412;
  --hl-type: #0b6a80;
}
@media (prefers-color-scheme: dark) {
  :root {
    --code-bg: #191c2e;
    --code-inline: rgba(255, 255, 255, .12);
    --hl-keyword: #c4a7ff;
    --hl-string: #7fd6a8;
    --hl-number: #f0b26b;
    --hl-comment: #a0a5c0;
    --hl-title: #8eb0ff;
    --hl-attr: #f5a38a;
    --hl-type: #6fd0e0;
  }
}
.hljs-keyword, .hljs-selector-tag, .hljs-doctag, .hljs-meta .hljs-keyword { color: var(--hl-keyword); }
.hljs-string, .hljs-regexp, .hljs-addition, .hljs-meta .hljs-string { color: var(--hl-string); }
.hljs-number, .hljs-literal, .hljs-symbol, .hljs-bullet, .hljs-link { color: var(--hl-number); }
.hljs-comment, .hljs-quote, .hljs-meta { color: var(--hl-comment); }
.hljs-comment, .hljs-quote { font-style: italic; }
.hljs-title, .hljs-section, .hljs-selector-id, .hljs-selector-class, .hljs-name { color: var(--hl-title); }
.hljs-attr, .hljs-attribute, .hljs-variable, .hljs-template-variable, .hljs-property, .hljs-deletion { color: var(--hl-attr); }
.hljs-type, .hljs-built_in, .hljs-tag { color: var(--hl-type); }
.hljs-emphasis { font-style: italic; }
.hljs-strong { font-weight: 650; }
</style>
