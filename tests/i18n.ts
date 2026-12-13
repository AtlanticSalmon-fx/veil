// Interface language checks (no server, no browser):
//   - every message used in the code ($t("…"), tr(c, "…"), <T msg="…">) has English
//   - English keeps the message's {placeholders} and has no Chinese left in it
//   - no English entry is unused
//   - no Chinese text is shown without going through $t / tr / <T>
// Run: npx tsx tests/i18n.ts
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseJs, parseExpression } from "@babel/parser";
import { parse as parseSfc } from "@vue/compiler-sfc";
import { parse as parseTemplate } from "@vue/compiler-dom";
import { addMessages, translate, pickLang, listJoin, type Dict } from "../src/shared/i18n/index.js";
import enShared from "../src/shared/i18n/en.js";
import enWeb from "../web/i18n/en.js";

const root = join(fileURLToPath(import.meta.url), "../..");
// Chinese characters and full-width punctuation.
const ZH = /[　-〿一-鿿＀-￯]/;
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${name}${ok || !detail ? "" : `\n    ${detail}`}`);
  if (!ok) failed++;
};

function files(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) files(p, out);
    else if (/\.(ts|vue)$/.test(f) && !f.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

type Use = { msg: string; file: string };
const used: Use[] = [];
const bare: string[] = []; // Chinese shown without $t
const dynamic: string[] = []; // $t(something that is not a plain string)
const CALLS = new Set(["$t", "tr", "translate"]);
// These hand a message on to translate(); the message itself is checked where it is written.
const PASS_THROUGH = ["src/shared/i18n/index.ts", "src/server/lang.ts", "web/i18n/T.vue"];

function scanJs(ast: any, file: string, src: string) {
  const walk = (node: any, _parent: any, _key: string | null) => {
    if (!node || typeof node.type !== "string") return;
    if (node.type === "ImportDeclaration" || node.type.startsWith("TS")) {
      if (node.type !== "TSAsExpression" && node.type !== "TSNonNullExpression" && node.type !== "TSSatisfiesExpression") return;
    }
    if (node.type === "CallExpression" && node.callee.type === "Identifier" && CALLS.has(node.callee.name)) {
      const at = node.callee.name === "$t" ? 0 : 1;
      const arg = node.arguments[at];
      if (arg?.type === "StringLiteral") used.push({ msg: arg.value, file });
      else if (!PASS_THROUGH.includes(file)) dynamic.push(`${file}: ${src.slice(node.start, node.end).slice(0, 80)}`);
      node.arguments.forEach((a: any, i: number) => i !== at && walk(a, node, "arguments"));
      return;
    }
    const text = node.type === "StringLiteral" ? node.value : node.type === "TemplateElement" ? node.value.raw : null;
    if (text !== null && ZH.test(text)) {
      const line = src.slice(0, node.start).split("\n").length;
      const lineText = src.split("\n")[line - 1] ?? "";
      if (!/i18n-ignore/.test(lineText)) bare.push(`${file}:${line}: ${text.slice(0, 60)}`);
    }
    for (const k of Object.keys(node)) {
      if (k === "loc" || k.endsWith("Comments")) continue;
      const v = node[k];
      if (Array.isArray(v)) v.forEach((c) => walk(c, node, k));
      else if (v && typeof v === "object") walk(v, node, k);
    }
  };
  walk(ast, null, null);
}

function scanExpr(code: string, file: string) {
  let ast;
  try {
    ast = parseExpression(code, { plugins: ["typescript"] });
  } catch {
    try {
      ast = parseJs(code, { sourceType: "module", plugins: ["typescript"] }).program;
    } catch {
      return; // v-for="x in y" and the like
    }
  }
  scanJs(ast, file, code);
}

function scanTemplate(node: any, file: string) {
  for (const p of node.props ?? []) {
    if (p.type === 6 && p.value) {
      if (node.tag === "T" && p.name === "msg") used.push({ msg: p.value.content, file });
      else if (ZH.test(p.value.content)) bare.push(`${file}: ${p.name}="${p.value.content.slice(0, 60)}"`);
    } else if (p.type === 7 && p.exp) scanExpr(p.exp.loc.source, file);
  }
  for (const k of node.children ?? []) {
    if (k.type === 2 && ZH.test(k.content)) bare.push(`${file}: ${k.content.trim().slice(0, 60)}`);
    else if (k.type === 5) scanExpr(k.content.loc.source, file);
    else if (k.type === 1) scanTemplate(k, file);
  }
}

const SKIP = [/src\/shared\/i18n\/en\.ts$/, /web\/i18n\/en\.ts$/];
for (const p of [...files(join(root, "src")), ...files(join(root, "web"))]) {
  const file = relative(root, p);
  if (SKIP.some((r) => r.test(file))) continue;
  const code = readFileSync(p, "utf8");
  if (p.endsWith(".vue")) {
    const d = parseSfc(code).descriptor;
    for (const s of [d.script, d.scriptSetup]) if (s) scanJs(parseJs(s.content, { sourceType: "module", plugins: ["typescript"] }).program, file, s.content);
    if (d.template) scanTemplate(parseTemplate(d.template.content, { comments: false }), file);
    for (const s of d.styles) {
      const m = /content:\s*"[^"]*[一-鿿][^"]*"/.exec(s.content);
      if (m) bare.push(`${file}: ${m[0]}`);
    }
  } else scanJs(parseJs(code, { sourceType: "module", plugins: ["typescript"] }).program, file, code);
}

const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
const dictFor = (file: string): Dict => (file.startsWith("web/") ? { ...enShared, ...enWeb } : enShared);

const needsEnglish = (msg: string) => ZH.test(msg);
if (process.env.I18N_DUMP) {
  // For whoever writes the translations: every message without English, as JSON.
  const need = (src: boolean) => [...new Set(used.filter((u) => needsEnglish(u.msg) && u.file.startsWith("web/") !== src && dictFor(u.file)[u.msg] === undefined).map((u) => u.msg))];
  const srcMsgs = need(true);
  console.log(JSON.stringify({ src: srcMsgs, web: need(false).filter((m) => !srcMsgs.includes(m)) }, null, 1));
  process.exit(0);
}
const missing = [...new Set(used.filter((u) => needsEnglish(u.msg) && dictFor(u.file)[u.msg] === undefined).map((u) => `${u.file}: ${u.msg}`))];
check("代码里用到的每句话都有英文", missing.length === 0, `${missing.length} 句没有英文：\n    ${missing.slice(0, 40).join("\n    ")}`);

const wrongHoles: string[] = [];
const stillChinese: string[] = [];
for (const [dict, name] of [[enShared, "src/shared/i18n/en.ts"], [enWeb, "web/i18n/en.ts"]] as const) {
  for (const [msg, en] of Object.entries(dict)) {
    const want = holes(msg);
    const sample = typeof en === "function" ? en(Object.fromEntries(want.map((h) => [h, 2]))) : en;
    if (ZH.test(sample)) stillChinese.push(`${name}: ${msg}`);
    if (typeof en === "string" && holes(en).some((h) => !want.includes(h))) wrongHoles.push(`${name}: ${msg} -> ${en}`);
  }
}
check("英文里的 {占位符} 都是原句里有的", wrongHoles.length === 0, wrongHoles.join("\n    "));
check("英文里没有残留中文", stillChinese.length === 0, stillChinese.join("\n    "));

const usedSet = new Set(used.map((u) => u.msg));
const unused = [...Object.keys(enShared).map((m) => `src/shared/i18n/en.ts: ${m}`), ...Object.keys(enWeb).map((m) => `web/i18n/en.ts: ${m}`)].filter((m) => !usedSet.has(m.slice(m.indexOf(": ") + 2)));
check("没有用不到的英文条目", unused.length === 0, unused.join("\n    "));
const twice = Object.keys(enWeb).filter((m) => m in enShared);
check("同一句话只在一个文件里翻译", twice.length === 0, twice.join("\n    "));

check("没有绕过 $t 直接显示的中文", bare.length === 0, `${bare.length} 处：\n    ${bare.slice(0, 60).join("\n    ")}\n    （确实不该翻译的，在那一行加注释 i18n-ignore）`);
check("$t 的第一个参数都是写死的句子", dynamic.length === 0, dynamic.join("\n    "));

// How translation behaves.
addMessages("en", { "{n} 条消息": (p) => (p.n === 1 ? "1 message" : `${p.n} messages`), "你@@宾语": "you", "你好，{name}": "Hello, {name}" });
check("没有英文时退回中文，@@ 后面的提示不显示", translate("en", "没翻译的话") === "没翻译的话" && translate("zh", "你@@宾语") === "你" && translate("en", "你@@宾语") === "you");
check("占位符和单复数", translate("en", "你好，{name}", { name: "Ann" }) === "Hello, Ann" && translate("zh", "你好，{name}", { name: "安" }) === "你好，安" && translate("en", "{n} 条消息", { n: 1 }) === "1 message" && translate("en", "{n} 条消息", { n: 3 }) === "3 messages");
check("语言选择：中文浏览器用中文，其他语言用英文", pickLang(["zh-TW", "en"]) === "zh" && pickLang(["en-US", "zh-CN"]) === "en" && pickLang(["fr-FR"]) === "en" && pickLang([], "zh") === "zh");
check("名单的连接符", listJoin(["a", "b"], "zh") === "a、b" && listJoin(["a", "b"], "en") === "a, b");

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
