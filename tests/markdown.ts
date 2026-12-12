// Message formatting (src/shared/markdown.ts): what is recognised, what is
// left as typed, and what must never come out of it. No server.
// Run: npm run test:markdown
import { parseMarkdownOrThrow as parse, parseInline, plainOf, safeHref, linkAt, type Block, type Inline } from "../src/shared/markdown.ts";
import { previewText } from "../src/client/messages.ts";
import { searchMessages } from "../src/client/search.ts";

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
/** A compact spelling of the tree, to compare against. */
const il = (kids: Inline[]): string =>
  kids
    .map((n) =>
      n.t === "text" ? n.text
      : n.t === "code" ? `<c>${n.text}</c>`
      : n.t === "at" ? `<@${n.user}>${n.text}</@>`
      : n.t === "link" ? `<a ${n.href}>${il(n.kids)}</a>`
      : `<${n.t[0]}>${il(n.kids)}</${n.t[0]}>`)
    .join("");
const bl = (list: Block[]): string =>
  list
    .map((b) =>
      b.t === "p" ? `<p>${il(b.kids)}</p>`
      : b.t === "h" ? `<h${b.level}>${il(b.kids)}</h${b.level}>`
      : b.t === "pre" ? `<pre ${b.lang}>${b.text}</pre>`
      : b.t === "quote" ? `<q>${bl(b.kids)}</q>`
      : b.t === "hr" ? "<hr>"
      : b.t === "list" ? `<${b.ordered ? "ol" : "ul"}>${b.items.map((it) => `<li${b.ordered ? " " + it.n : ""}>${bl(it.kids)}</li>`).join("")}</${b.ordered ? "ol" : "ul"}>`
      : `<table>${[b.head, ...b.rows].map((r) => `<tr>${r.map((c) => `<td>${il(c)}</td>`).join("")}</tr>`).join("")}</table>`)
    .join("");
const same = (name: string, text: string, want: string, mentions = []) => {
  const got = bl(parse(text, mentions));
  check(name, got === want, got === want ? "" : `\n      输入 ${JSON.stringify(text)}\n      得到 ${got}\n      应为 ${want}`);
};
const plain = (name: string, text: string) => same(name, text, `<p>${text}</p>`);

// ---- formatting ----
same("加粗、斜体、删除线、行内代码", "**粗** *斜* _斜_ ~~删~~ `a*b`", "<p><b>粗</b> <i>斜</i> <i>斜</i> <s>删</s> <c>a*b</c></p>");
same("中文之间不用空格也行", "这是**重点**和*提示*。", "<p>这是<b>重点</b>和<i>提示</i>。</p>");
same("粗斜体嵌套", "***都有*** *斜 **粗*** **粗 *斜***", "<p><b><i>都有</i></b> <i>斜 <b>粗</b></i> <b>粗 <i>斜</i></b></p>");
same("反斜杠取消格式", "\\*不是斜体\\* \\`不是代码\\`", "<p>*不是斜体* `不是代码`</p>");
same("代码里的反斜杠和星号原样", "`C:\\dir\\` ``a`b``", "<p><c>C:\\dir\\</c> <c>a`b</c></p>");
same("一个换行就是换行", "第一行\n第二行", "<p>第一行\n第二行</p>");
same("空行分段", "一\n\n二", "<p>一</p><p>二</p>");
same("代码块带语言", "看这段：\n```js\nconst a = 1 < 2;\n```\n完", "<p>看这段：</p><pre js>const a = 1 < 2;</pre><p>完</p>");
same("代码块里不解析格式", "```\n**x** [a](https://a.example)\n```", "<pre >**x** [a](https://a.example)</pre>");
same("没写完的代码块（AI 还在回答）", "```py\nprint(1)", "<pre py>print(1)</pre>");
same("波浪线代码块", "~~~\nx\n~~~", "<pre >x</pre>");
same("无序列表和嵌套", "- 一\n- 二\n  - 二点一\n* 三", "<ul><li><p>一</p></li><li><p>二</p><ul><li><p>二点一</p></li></ul></li><li><p>三</p></li></ul>");
same("有序列表保留写的数字", "1. 甲\n3. 丙", "<ol><li 1><p>甲</p></li><li 3><p>丙</p></li></ol>");
same("列表紧跟在文字后面", "要买：\n- 米\n- 面\n就这些", "<p>要买：</p><ul><li><p>米</p></li><li><p>面</p></li></ul><p>就这些</p>");
same("列表项之间隔一个空行", "1. 甲\n\n2. 乙", "<ol><li 1><p>甲</p></li><li 2><p>乙</p></li></ol>");
same("引用和引用里的格式", "> 原话 **重点**\n> 第二行\n回复", "<q><p>原话 <b>重点</b>\n第二行</p></q><p>回复</p>");
same("引用里的列表", "> - a\n> - b", "<q><ul><li><p>a</p></li><li><p>b</p></li></ul></q>");
same("标题和分隔线（AI 的回答常有）", "## 结论 ##\n---\n正文", "<h2>结论</h2><hr><p>正文</p>");
same("表格", "| 项 | 值 |\n|---|---|\n| a | **1** |\n| b |", "<table><tr><td>项</td><td>值</td></tr><tr><td>a</td><td><b>1</b></td></tr><tr><td>b</td><td></td></tr></table>");

// ---- left as typed: chat is not a document ----
plain("算式不是斜体", "2 * 3 * 4 = 24，5*3 和 6*2");
plain("下划线名字不是斜体", "snake_case_name 和 __init__ 和 a_b_c");
plain("表情不是引用", ">_< 好吧");
plain("井号后面没空格不是标题", "#话题 #1 完成");
plain("减号后面没空格不是列表", "-5 度，3.14，2024.12.11");
plain("单独的星号、波浪线、反引号", "~ * ` ** ~~ `` [ ] ( ) < > |");
plain("没闭合的格式", "**没有结尾 *也没有 `还是没有 ~~没有");
plain("原始 HTML 只是文字", `<img src=x onerror=alert(1)><script>alert(1)</script><b>x</b>`);

// ---- links ----
same("裸链接，中文标点处结束", "看 https://a.example/x，然后 (见 https://a.example/wiki/A_(b)).", "<p>看 <a https://a.example/x>https://a.example/x</a>，然后 (见 <a https://a.example/wiki/A_(b)>https://a.example/wiki/A_(b)</a>).</p>");
same("带文字的链接", "[文档](https://a.example/doc) 和 [**粗**的](https://b.example/ \"标题\")", "<p><a https://a.example/doc>文档</a> 和 <a https://b.example/><b>粗</b>的</a></p>");
same("尖括号链接", "<https://a.example/x>", "<p><a https://a.example/x>https://a.example/x</a></p>");
same("图片不加载，变成链接", "![示意图](https://t.example/pixel.png)", "<p><a https://t.example/pixel.png>示意图</a></p>");
same("格式里的链接", "**见 https://a.example/x**", "<p><b>见 <a https://a.example/x>https://a.example/x</a></b></p>");
for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:x", "file:///etc/passwd", "//evil.example", "/relative", "java\tscript:alert(1)", " javascript:alert(1)", "https://user:pw@evil.example/", "https://bank.example@evil.example/", "http://", "https://a.example/\u202egnp.exe", "blob:https://a.example/x", "intent://x#Intent;end", "tel:123"]) {
  const tree = JSON.stringify(parse(`[点我](${bad}) <${bad}> ![x](${bad}) ${bad}`));
  const hrefs = [...tree.matchAll(/"href":"([^"]*)"/g)].map((m) => m[1]);
  check(`不是能点的地址：${JSON.stringify(bad)}`, safeHref(bad) === "" && !tree.includes('"点我"') && hrefs.every((h) => /^https?:\/\/[^@/]+\//.test(h) && !/user|bank/.test(h)), hrefs.join(" "));
}
check("脚本地址写成链接：没有 link 节点", !bl(parse("[x](javascript:alert(1)) [y](data:text/html,x) [z](vbscript:x)")).includes("<a "));
same("显示成别的网址的链接不做成链接（真实地址露出来）", "[https://bank.example/login](https://evil.example/x)", "<p>[https://bank.example/login](<a https://evil.example/x>https://evil.example/x</a>)</p>");
same("同一个站的网址文字可以", "[a.example/doc](https://a.example/doc?x=1)", "<p>[a.example/doc](<a https://a.example/doc?x=1>https://a.example/doc?x=1</a>)</p>".replace(/^.*$/, "<p><a https://a.example/doc?x=1>a.example/doc</a></p>"));
same("文件名不算网址", "[README.md](https://github.com/x/y)", "<p><a https://github.com/x/y>README.md</a></p>");
same("链接文字里的隐藏方向字符被去掉", "[a\u202eb](https://a.example/)", "<p><a https://a.example/>ab</a></p>");
check("链接后面的标点不算进去", linkAt("https://a.example/x。", 0) === "https://a.example/x" && linkAt("https://a.example/x).", 0) === "https://a.example/x" && linkAt("https://a.example/x?a=1&b=2!", 0) === "https://a.example/x?a=1&b=2");
check("地址用解析后的写法", safeHref("HTTPS://A.Example/a b") === "https://a.example/a%20b" && safeHref("mailto:a@b.example") === "mailto:a@b.example");

// ---- mentions ----
const who = [{ user: "bob", names: ["Bob_x", "bob"] }, { user: "*", names: ["所有人", "all"] }] as any;
same("提到的人在格式里也认得", "**@Bob_x 看一下** @所有人 _@bob_", "<p><b><@bob>@Bob_x</@> 看一下</b> <@*>@所有人</@> <i><@bob>@bob</@></i></p>", who);
same("代码里的 @ 不是提到", "`@Bob_x`\n```\n@所有人\n```", "<p><c>@Bob_x</c></p><pre >@所有人</pre>", who);
same("名字里的下划线不被当成斜体", "@Bob_x 和 @Bob_x 的_", "<p><@bob>@Bob_x</@> 和 <@bob>@Bob_x</@> 的_</p>", who);
same("没声明的 @ 只是文字", "@carol 你好", "<p>@carol 你好</p>", who);

// ---- plain text for previews ----
const p = (a: string, b: string) => check(`纯文本：${JSON.stringify(a)}`, plainOf(a) === b, plainOf(a) === b ? "" : `得到 ${JSON.stringify(plainOf(a))}`);
p("普通消息原样", "普通消息原样");
p("**重要** 见 [文档](https://a.example) 和 `code`", "重要 见 文档 和 code");
p("- 一\n- 二\n\n1. 甲", "- 一\n- 二\n1. 甲");
p("> 引用\n\n```js\nlet a;\n```", "引用\nlet a;");
p("2 * 3 * 4 和 snake_case", "2 * 3 * 4 和 snake_case");
p("**", "**");
p("# 标题", "标题");
check("附件名不去格式", previewText({ kind: "file", text: "my_file_v2_.txt" }).includes("my_file_v2_.txt"));
check("消息预览去格式", previewText({ kind: "text", text: "**好的** ~~不~~" }) === "好的 不" && previewText({ kind: "ai", text: "## 结论\n- a" }) === "结论\n- a");

// ---- search ----
{
  const src = [{ room: "r", title: "群", nameOf: (u: string) => u, messages: [
    { id: "1", seq: 1, kind: "text", sender: "amy", text: "**发布**计划见 [文档](https://docs.example/plan)", epoch: 0, ts: 1 },
    { id: "2", seq: 2, kind: "text", sender: "amy", text: "跨着格式的词：发**布**", epoch: 0, ts: 2 },
  ] as any }];
  const one = searchMessages(src, "发布计划").hits;
  check("搜索：格式符号不挡住词", one.length === 1 && one[0].snippet === "发布计划见 文档", JSON.stringify(one));
  const url = searchMessages(src, "docs.example").hits;
  check("搜索：链接地址也搜得到，这时显示原文", url.length === 1 && url[0].snippet.includes("https://docs.example/plan"), JSON.stringify(url));
  check("搜索：原文里的写法也搜得到", searchMessages(src, "**布**").hits.length === 1);
}

// ---- bounded work ----
const cases: Record<string, string> = {
  "一串星号": "*a ".repeat(60_000),
  "一串反引号": "`a ".repeat(60_000),
  "一串方括号": "[".repeat(200_000),
  "一串尖括号": "<http".repeat(40_000),
  "一串引用符": ">".repeat(200_000),
  "一串列表符": "- ".repeat(50_000) + "x",
  "很长的网址": "https://a/" + ")".repeat(190_000),
  "标题加空格": "# " + " ".repeat(190_000) + "x",
  "一串下划线": "_a".repeat(90_000),
  "混在一起": "**a*b~~c`d[e](".repeat(12_000),
  "很多行": "- a\n".repeat(40_000),
  "大表格": "|a|b|\n|-|-|\n" + "|1|2|\n".repeat(30_000),
  "嵌套引用加列表": ("> ".repeat(6) + "- ".repeat(6) + "x\n").repeat(5_000),
  "链接文字很长": "[" + "a".repeat(100_000) + "](https://a.example)" + "[x](".repeat(20_000),
};
for (const [name, text] of Object.entries(cases)) {
  const t0 = performance.now();
  parse(text);
  plainOf(text);
  const ms = performance.now() - t0;
  check(`耗时有上限：${name}（${text.length} 字，${ms.toFixed(0)} ms）`, ms < 1500);
}
check("超长文本原样返回", bl(parse("*x*".repeat(80_000))) === `<p>${"*x*".repeat(80_000)}</p>`);
check("行内解析同样", il(parseInline("**a** `b`")) === "<b>a</b> <c>b</c>" && parseInline("").length === 0);

console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
process.exit(failures ? 1 : 0);
